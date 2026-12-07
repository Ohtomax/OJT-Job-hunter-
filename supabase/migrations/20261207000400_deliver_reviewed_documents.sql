begin;

grant select (user_id,id,application_id,category,purpose,status,object_key,original_filename,media_type,byte_size,sha256)
    on app.documents to ojt_dispatch_executor;
grant select (object_key,media_type,sha256) on app.documents to ojt_review_executor;
grant select (original_filename,media_type) on app.cv_versions to ojt_review_executor;
grant select on app.draft_documents to ojt_dispatch_executor;
create policy dispatch_owned_document on app.documents for select to ojt_dispatch_executor
    using (user_id = (select app.worker_subject(array['dispatch'])) and purpose = 'submission');
create policy dispatch_owned_document_selection on app.draft_documents for select to ojt_dispatch_executor
    using (user_id = (select app.worker_subject(array['dispatch'])));
grant execute on function app.dispatch_artifacts(uuid,uuid) to ojt_review_executor;

-- Revalidate the complete pinned selection in both the approval and handoff transactions.
create function app.draft_document_error(owner_id uuid, revision_id uuid)
returns text
language sql stable
set search_path = pg_catalog
as $$
    select case
        when exists (select from jsonb_array_elements(d.document_requirements) r where not exists (
            select from app.draft_documents s where s.user_id = d.user_id and s.draft_id = d.id
                and s.requirement_id = r->>'id')) then 'required_documents_missing'
        when selected.count > 10 or selected.invalid or (selected.count > 0 and not d.document_review_required)
            or c.byte_size + coalesce(d.letter_size,0) + selected.bytes > 15728640 then 'invalid_documents'
        else null end
    from app.drafts d join app.cv_versions c on c.user_id = d.user_id and c.id = d.cv_version_id
    cross join lateral (
        select count(*) as count, coalesce(sum(f.byte_size),0) as bytes,
            coalesce(bool_or(f.id is null or f.id in (d.id,d.cv_version_id) or f.status <> 'ready' or f.purpose <> 'submission'
                or (f.application_id is not null and f.application_id <> d.application_id)), false) as invalid
        from app.draft_documents s left join app.documents f on f.user_id = s.user_id and f.id = s.document_id
        where s.user_id = d.user_id and s.application_id = d.application_id and s.draft_id = d.id
    ) as selected
    where d.user_id = owner_id and d.id = revision_id;
$$;
revoke execute on function app.draft_document_error(uuid,uuid) from public;
grant execute on function app.draft_document_error(uuid,uuid) to ojt_review_executor, ojt_dispatch_executor;

create or replace function app.resolve_draft_documents(owner_id uuid, application_id uuid, previous_draft uuid,
    requirements jsonb, selections jsonb, automatic boolean, letter_size bigint)
returns jsonb
language plpgsql stable
set search_path = pg_catalog
as $$
declare
    chosen jsonb;
    size_bytes bigint;
    base_bytes bigint;
begin
    if selections is null then
        select coalesce(jsonb_agg(jsonb_build_object('document_id', s.document_id, 'requirement_id', s.requirement_id)
            order by s.position), '[]') into selections from app.draft_documents s
        where s.user_id = owner_id and s.application_id = $2 and s.draft_id = previous_draft;
    end if;
    if jsonb_typeof(selections) is distinct from 'array' then return null; end if;
    if jsonb_array_length(selections) > 10 then return null; end if;
    if jsonb_array_length(selections) = 0 then return '[]'; end if;
    select c.byte_size + letter_size into base_bytes from app.applications a join app.cv_versions c
        on c.user_id = a.user_id and c.id = a.cv_version_id where a.user_id = owner_id and a.id = $2;
    select coalesce(jsonb_agg(jsonb_build_object('document_id', d.id, 'requirement_id', s.value->>'requirement_id',
        'selected_by', coalesce(p.selected_by, case when automatic then 'ai' else 'candidate' end),
        'selection_reason', coalesce(p.selection_reason, case when automatic then 'One eligible file matches the posting requirement'
            else 'Selected by the candidate' end)) order by s.ordinality), '[]'), coalesce(sum(d.byte_size), 0)
    into chosen, size_bytes
    from jsonb_array_elements(selections) with ordinality s(value, ordinality)
    join app.documents d on d.user_id = owner_id and d.id::text = lower(s.value->>'document_id')
        and d.id <> (select a.cv_version_id from app.applications a where a.user_id = owner_id and a.id = $2)
        and d.status = 'ready' and d.purpose = 'submission' and (d.application_id is null or d.application_id = $2)
    left join lateral (select r from jsonb_array_elements(requirements) r where r->>'id' = s.value->>'requirement_id') req on true
    left join app.draft_documents p on p.user_id = owner_id and p.application_id = $2 and p.draft_id = previous_draft
        and p.document_id = d.id and p.requirement_id is not distinct from s.value->>'requirement_id'
    where ((not automatic and s.value->>'requirement_id' is null)
        or (req.r is not null and (req.r->>'category' = d.category or (not automatic and req.r->>'category' is null))))
        and (not automatic or not exists (select from app.documents x where x.user_id = owner_id and x.id <> d.id
            and x.category = d.category and x.status = 'ready' and x.purpose = 'submission'
            and (x.application_id is null or x.application_id = $2)));
    if (not automatic and jsonb_array_length(chosen) <> jsonb_array_length(selections))
        or jsonb_array_length(chosen) <> (select count(distinct s->>'document_id') from jsonb_array_elements(chosen) s)
        or (select count(s->>'requirement_id') <> count(distinct s->>'requirement_id') from jsonb_array_elements(chosen) s)
        or base_bytes is null or base_bytes + size_bytes > 15728640 then
        if automatic then return '[]'; end if;
        return null;
    end if;
    return chosen;
end;
$$;

create or replace function app.dispatch_artifacts(owner_id uuid, revision_id uuid)
returns jsonb
language sql stable
set search_path = pg_catalog
as $$
    select jsonb_build_array(jsonb_build_object('kind', 'cv', 'file_id', c.id, 'object_key', c.object_key,
        'filename', c.original_filename, 'media_type', c.media_type, 'size_bytes', c.byte_size, 'sha256', encode(c.sha256,'hex')))
        || case when d.letter_object_key is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
            'kind', 'cover_letter', 'file_id', d.id, 'object_key', d.letter_object_key, 'filename', d.letter_filename,
            'media_type', 'application/pdf', 'size_bytes', d.letter_size, 'sha256', encode(d.letter_sha256,'hex'))) end
        || coalesce((select jsonb_agg(jsonb_build_object('kind', 'ojt_document', 'file_id', f.id,
            'object_key', f.object_key, 'filename', f.original_filename, 'media_type', f.media_type,
            'size_bytes', f.byte_size, 'sha256', encode(f.sha256, 'hex')) order by s.position)
            from app.draft_documents s join app.documents f on f.user_id = s.user_id and f.id = s.document_id
            where s.user_id = d.user_id and s.application_id = d.application_id and s.draft_id = d.id
                and f.purpose = 'submission' and f.status = 'ready'
                and (f.application_id is null or f.application_id = d.application_id)), '[]'::jsonb)
    from app.drafts d join app.cv_versions c on c.user_id = d.user_id and c.id = d.cv_version_id and c.parse_state = 'ready'
    where d.user_id = owner_id and d.id = revision_id;
$$;

create or replace function app.authorize_review_files(application_id uuid, expected bigint, draft_id uuid, storage_subject uuid)
returns table (object_key text, byte_size bigint, sha256 bytea)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    context jsonb := app.review_context(application_id, expected, null, 'approve', draft_id);
    asset record;
begin
    if context->>'result' is distinct from 'ok' then return; end if;
    for asset in
        select f->>'object_key' as object_key, (f->>'size_bytes')::bigint as byte_size, decode(f->>'sha256','hex') as sha256
        from jsonb_array_elements(app.dispatch_artifacts(candidate, draft_id)) f
        where app.draft_document_error(candidate, draft_id) is null
    loop
        insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
        values (candidate, storage_subject, 'candidate-files', asset.object_key, 'read', clock_timestamp() + interval '2 minutes');
        return query select asset.object_key, asset.byte_size, asset.sha256;
    end loop;
end;
$$;

create or replace function app.approve_candidate_draft(application_id uuid, expected bigint, draft_id uuid, confirm_distinct boolean,
    expected_source_hash text, expected_full_name text)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    context jsonb;
    next_version bigint;
    document_error text;
begin
    perform from app.applications a where a.user_id = candidate and a.id = $1 for update;
    context := app.review_context(application_id, expected, null, 'approve', draft_id);
    if context->>'result' <> 'ok' then return context->>'result'; end if;
    if context->'source'->>'content_hash' is distinct from expected_source_hash
        or context->'draft'->'source_snapshot'->>'content_hash' is distinct from expected_source_hash
        or context->>'full_name' is distinct from expected_full_name then return 'source'; end if;
    if context->>'requires_distinct_vacancy' = 'true' and confirm_distinct is distinct from true then return 'distinct'; end if;
    document_error := app.draft_document_error(candidate, draft_id);
    if document_error is not null then return document_error; end if;
    if context->>'rule_current' is distinct from 'true' or context->'cv' = 'null'::jsonb
        or exists (select from jsonb_array_elements_text(context->'draft'->'review_flags') f
            where f not in ('candidate_authored','distinct_vacancy_review')) then return 'unresolved'; end if;
    update app.applications a set approved_draft_id = draft_id, workflow = 'queued', hold_reason = null
    where a.user_id = candidate and a.id = $1 returning version into next_version;
    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (candidate, 'dispatch', concat(application_id, ':', draft_id, ':', next_version), jsonb_build_object('application_id', application_id,
        'application_version', next_version, 'draft_id', draft_id, 'confirm_distinct_vacancy', coalesce(confirm_distinct, false)),
        clock_timestamp(), 5);
    return 'ok';
end;
$$;

create or replace function app.admit_dispatch(expected_mailbox uuid, mailbox_revision bigint, verified_artifacts jsonb, payload_digest bytea)
returns jsonb
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    packet app.drafts;
    prior app.dispatches;
    profile record;
    mailbox record;
    sending_rule record;
    selected record;
    requires_confirmation boolean;
    quota record;
    current_timepoint timestamptz;
    owner_charges bigint;
    rule_charges bigint;
    reason text;
    retry_at timestamptz;
    next_version bigint;
    jitter integer;
    manifest jsonb;
    conflicts jsonb;
    sealed_id uuid;
    attempt integer;
    message_id text;
begin
    if lease.kind is distinct from 'dispatch' or not app.lock_job(lease.id, lease.lease_token) then
        return jsonb_build_object('result','stale');
    end if;
    select p.time_zone, p.daily_email_cap, p.quota_window_start, p.quota_window_end, p.quota_zone, p.next_send_at
    into profile from app.profiles p where p.user_id = lease.user_id for update;

    select a.* into application from app.applications a where a.user_id = lease.user_id
        and a.id = (lease.payload->>'application_id')::uuid for update;
    if application.workflow is distinct from 'queued' or application.version is distinct from (lease.payload->>'application_version')::bigint
        or application.current_draft_id is distinct from (lease.payload->>'draft_id')::uuid then
        return jsonb_build_object('result','stale');
    end if;

    select r.enabled, r.version, r.mode, r.daily_email_cap into sending_rule from app.rules r
        where r.user_id = lease.user_id and r.id = application.rule_id for share;
    select c.id, c.mailbox_email, c.version, c.state, c.scopes into mailbox from app.gmail_connections c
        where c.user_id = lease.user_id and c.state in ('connected','reauth_required') for share;
    select o.requires_distinct_vacancy_review into requires_confirmation from app.opportunities o
        where o.user_id = lease.user_id and o.id = application.opportunity_id for share;
    select s.id, s.application_method, s.recruiter_email, s.subject_template, s.cover_letter_required, s.instructions,
        s.is_current, s.availability, s.expires_at, s.content_sha256 into selected from app.listing_sources s
        where s.user_id = lease.user_id and s.opportunity_id = application.opportunity_id and s.id = application.selected_source_id for share;
    select d.* into packet from app.drafts d where d.user_id = lease.user_id and d.application_id = application.id
        and d.id = application.current_draft_id;
    select d.* into prior from app.dispatches d where d.user_id = lease.user_id and d.application_id = application.id for update;
    if prior.id is not null and (prior.state <> 'nonaccepted' or jsonb_array_length(prior.rejection_history) <> prior.attempt_no) then
        return jsonb_build_object('result','stale');
    end if;

    current_timepoint := clock_timestamp();
    if lease.lease_until <= current_timepoint then return jsonb_build_object('result','stale'); end if;

    select * into quota from app.dispatch_quota_window(current_timepoint, profile.time_zone,
        profile.quota_window_start, profile.quota_window_end, profile.quota_zone);
    update app.profiles p set quota_window_start = quota.window_start, quota_window_end = quota.window_end, quota_zone = quota.window_zone
    where p.user_id = lease.user_id and (p.quota_window_start,p.quota_window_end,p.quota_zone)
        is distinct from (quota.window_start,quota.window_end,quota.window_zone);

    manifest := app.dispatch_artifacts(lease.user_id, packet.id);
    select coalesce(jsonb_agg(jsonb_build_array(s.id, encode(s.content_sha256,'hex')) order by s.id), '[]') into conflicts
    from app.listing_sources s where s.user_id = lease.user_id and s.opportunity_id = application.opportunity_id
        and s.id <> selected.id and s.is_current and s.application_method = 'direct_email'
        and s.availability <> 'closed' and (s.expires_at is null or s.expires_at > current_timepoint)
        and (lower(s.recruiter_email), s.subject_template, s.cover_letter_required, s.instructions->>'letter_format')
            is distinct from (lower(selected.recruiter_email), selected.subject_template,
                selected.cover_letter_required, selected.instructions->>'letter_format');
    if selected.application_method is distinct from 'direct_email' or selected.is_current is distinct from true
        or selected.availability = 'closed' or selected.expires_at <= current_timepoint
        or encode(selected.content_sha256,'hex') is distinct from packet.source_snapshot->>'content_hash'
        or packet.source_id is distinct from selected.id or packet.cv_version_id is distinct from application.cv_version_id
        or packet.recipient is null or packet.recipient is distinct from selected.recruiter_email
        or nullif(btrim(packet.subject), '') is null or nullif(btrim(packet.body_text), '') is null then
        reason := 'source_changed';
    elsif sending_rule.enabled is distinct from true then reason := 'rule_changed';
    elsif requires_confirmation and (application.approved_draft_id is distinct from packet.id
        or lease.payload->>'confirm_distinct_vacancy' is distinct from 'true') then reason := 'distinct_vacancy_review';
    elsif conflicts <> '[]'::jsonb and (packet.source_snapshot->>'candidate_selected_source' is distinct from 'true'
        or packet.source_snapshot->'conflicts' is distinct from conflicts) then reason := 'source_conflict';
    elsif application.approved_draft_id is distinct from packet.id and (packet.document_review_required
        or sending_rule.mode <> 'auto_send'
        or application.match_evidence->>'empty_requirement_set' = 'true') then reason := 'approval_required';
    elsif exists (select from unnest(packet.review_flags) f where f not in ('candidate_authored','distinct_vacancy_review')) then
        reason := 'review_unresolved';
    elsif app.draft_document_error(lease.user_id, packet.id) is not null then reason := 'artifact_unavailable';
    elsif manifest is null or manifest is distinct from verified_artifacts or octet_length(payload_digest) is distinct from 32
        or (selected.cover_letter_required is true and (nullif(btrim(packet.cover_letter_text), '') is null
            or (selected.instructions->>'letter_format' is distinct from 'inline' and packet.letter_object_key is null))) then
        reason := 'artifact_unavailable';
    elsif prior.id is not null and ((expected_mailbox is not null and prior.gmail_connection_id <> expected_mailbox)
        or (prior.draft_id, prior.attachment_manifest, prior.payload_sha256)
            is distinct from (packet.id, verified_artifacts, payload_digest)) then reason := 'sealed_payload_changed';
    end if;
    if reason is not null then
        if prior.id is not null then reason := 'sealed_payload_changed'; end if;
        update app.applications a set workflow = 'needs_review', approved_draft_id = null, hold_reason = reason
        where a.user_id = lease.user_id and a.id = application.id;
        if not app.finish_job(lease.id, lease.lease_token, null, null) then
            raise serialization_failure using message = 'Dispatch lease changed';
        end if;
        return jsonb_build_object('result','review','reason',reason);
    end if;

    select count(*), count(*) filter (where d.rule_id = application.rule_id) into owner_charges, rule_charges
    from app.dispatches d where d.user_id = lease.user_id and d.charge_window_start = quota.window_start
        and d.state in ('in_flight','unknown','accepted');

    if profile.daily_email_cap = 0 or sending_rule.daily_email_cap = 0 then
        reason := 'daily_cap';
        retry_at := current_timepoint + interval '2 minutes';
    elsif owner_charges >= profile.daily_email_cap or rule_charges >= sending_rule.daily_email_cap then
        reason := 'daily_cap';
        retry_at := greatest(quota.window_end, profile.next_send_at);
    elsif mailbox.id is distinct from expected_mailbox or mailbox.id is null or mailbox.version is distinct from mailbox_revision
        or mailbox.state is distinct from 'connected' or not ('https://www.googleapis.com/auth/gmail.send' = any(mailbox.scopes)) then
        reason := 'gmail_reauth';
        retry_at := current_timepoint + interval '2 minutes';
    elsif current_timepoint < profile.next_send_at then
        reason := 'send_stagger';
        retry_at := profile.next_send_at;
    end if;
    if reason is not null then
        update app.applications a set hold_reason = reason where a.user_id = lease.user_id and a.id = application.id
            and a.hold_reason is distinct from reason returning version into next_version;
        if not app.defer_dispatch_admission(reason, retry_at, coalesce(next_version, application.version)) then
            raise serialization_failure using message = 'Dispatch lease changed';
        end if;
        return jsonb_build_object('result','deferred','reason',reason,'available_at',retry_at);
    end if;

    if sending_rule.version is distinct from application.rule_version then
        reason := case when prior.id is null then 'rule_changed' else 'sealed_payload_changed' end;
        update app.applications a set workflow = 'needs_review', approved_draft_id = null, hold_reason = reason
        where a.user_id = lease.user_id and a.id = application.id;
        if not app.finish_job(lease.id, lease.lease_token, null, null) then
            raise serialization_failure using message = 'Dispatch lease changed';
        end if;
        return jsonb_build_object('result','review','reason',reason);
    end if;

    current_timepoint := clock_timestamp();
    if current_timepoint >= least(lease.lease_until, quota.window_end) then
        raise serialization_failure using message = 'Dispatch admission expired before handoff';
    end if;
    jitter := floor(random() * 121)::integer;
    message_id := concat('<ojt-', application.id, '@applications.ojt-job-hunter.invalid>');
    if prior.id is null then
        insert into app.dispatches (user_id, application_id, draft_id, rule_id, gmail_connection_id,
            state, rfc_message_id, sender, recipient, subject, body_text, cover_letter_text, attachment_manifest, payload_sha256,
            attempt_no, handoff_at, charge_window_start, charge_window_end, charge_zone, jitter_seconds)
        values (lease.user_id, application.id, packet.id, application.rule_id, mailbox.id,
            'in_flight', message_id, mailbox.mailbox_email, packet.recipient, packet.subject, packet.body_text, packet.cover_letter_text,
            manifest, payload_digest, 1, current_timepoint, quota.window_start, quota.window_end, quota.window_zone, jitter)
        returning id, attempt_no into sealed_id, attempt;
    else
        update app.dispatches d set state = 'in_flight', attempt_no = d.attempt_no + 1, handoff_at = current_timepoint,
            charge_window_start = quota.window_start, charge_window_end = quota.window_end, charge_zone = quota.window_zone,
            jitter_seconds = jitter, last_error_code = null where d.id = prior.id and d.user_id = lease.user_id
        returning id, attempt_no, rfc_message_id into sealed_id, attempt, message_id;
    end if;
    update app.profiles p set next_send_at = current_timepoint + interval '5 minutes' + make_interval(secs => jitter)
    where p.user_id = lease.user_id;
    update app.applications a set workflow = 'sending', hold_reason = null where a.id = application.id and a.user_id = lease.user_id;
    return jsonb_build_object('result','admitted','dispatch_id',sealed_id,'attempt_no',attempt,'rfc_message_id',message_id);
end;
$$;

create or replace function app.open_dispatch(storage_subject uuid)
returns jsonb
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    packet app.drafts;
    prior app.dispatches;
    mailbox record;
    posting record;
    candidate_name text;
    manifest jsonb;
    file jsonb;
begin
    if lease.kind is distinct from 'dispatch' or not app.lock_job(lease.id,lease.lease_token) then return null; end if;
    select a.* into application from app.applications a where a.user_id=lease.user_id
        and a.id=(lease.payload->>'application_id')::uuid;
    if application.workflow='sending' then
        select d.* into prior from app.dispatches d where d.user_id=lease.user_id and d.application_id=application.id
            and d.state='in_flight' and d.draft_id=(lease.payload->>'draft_id')::uuid;
        if found then perform app.finish_dispatch(prior.id,prior.attempt_no,'unknown',null,null,null,null); end if;
        return null;
    end if;
    if application.workflow is distinct from 'queued' or application.version is distinct from (lease.payload->>'application_version')::bigint
        or application.current_draft_id is distinct from (lease.payload->>'draft_id')::uuid then
        perform app.finish_job(lease.id,lease.lease_token,null,null);
        return null;
    end if;
    select c.id,c.version,c.mailbox_email into mailbox from app.gmail_connections c where c.user_id=lease.user_id and c.state='connected'
        and 'https://www.googleapis.com/auth/gmail.send'=any(c.scopes)
        and (lease.payload->>'gmail_connection_id' is null or c.id=(lease.payload->>'gmail_connection_id')::uuid);
    if not found then perform app.defer_unready_dispatch('gmail_reauth',null,null); return null; end if;
    select d.* into packet from app.drafts d where d.user_id=lease.user_id and d.application_id=application.id and d.id=application.current_draft_id;
    if packet.document_review_required and application.approved_draft_id is distinct from packet.id then
        perform app.defer_unready_dispatch('review_unresolved',null,null);
        return null;
    end if;
    select s.title,s.description,s.subject_template,s.recruiter_email,s.cover_letter_required,s.instructions into posting
        from app.listing_sources s where s.user_id=lease.user_id and s.id=application.selected_source_id and s.opportunity_id=application.opportunity_id;
    select p.full_name into candidate_name from app.profiles p where p.user_id=lease.user_id;
    manifest := app.dispatch_artifacts(lease.user_id,packet.id);
    if manifest is null or app.draft_document_error(lease.user_id, packet.id) is not null then perform app.defer_unready_dispatch('artifact_unavailable',null,null); return null; end if;

    for file in select jsonb_array_elements(manifest) loop
        insert into app.storage_grants(user_id,service_auth_uid,bucket_id,object_key,operation,job_id,lease_token,expires_at)
        values(lease.user_id,storage_subject,'candidate-files',file->>'object_key','read',lease.id,lease.lease_token,
            least(lease.lease_until,clock_timestamp()+interval '90 seconds'));
    end loop;
    return jsonb_build_object('user_id',lease.user_id,'application_id',application.id,'draft_id',packet.id,
        'mailbox_id',mailbox.id,'mailbox_version',mailbox.version::text,'sender',mailbox.mailbox_email,
        'recipient',packet.recipient,'subject',packet.subject,'body',packet.body_text,'letter',packet.cover_letter_text,
        'draft_created_at',packet.created_at,'full_name',candidate_name,'posting',to_jsonb(posting),'artifacts',manifest,
        'document_requirements',packet.document_requirements,'document_review_required',packet.document_review_required,
        'rfc_message_id',concat('<ojt-',application.id,'@applications.ojt-job-hunter.invalid>'));
end;
$$;

create or replace function app.authorize_drawer_file(application_id uuid, file_id uuid, storage_subject uuid)
returns table (object_key text, byte_size bigint, sha256 bytea)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    asset record;
begin
    select f.value->>'object_key' as key, (f.value->>'size_bytes')::bigint as size,
        decode(f.value->>'sha256', 'hex') as digest into asset
    from app.dispatches s cross join lateral jsonb_array_elements(s.attachment_manifest) as f(value)
    where s.user_id = candidate and s.application_id = $1 and s.state = 'accepted'
        and f.value->>'file_id' = $2::text;

    if not found then
        select c.object_key as key, c.byte_size as size, c.sha256 as digest into asset
        from app.applications a join app.drafts d on d.user_id = a.user_id and d.id = a.current_draft_id
        join app.cv_versions c on c.user_id = d.user_id and c.id = d.cv_version_id
        where a.user_id = candidate and a.id = $1 and c.id = $2
        union all
        select d.letter_object_key, d.letter_size, d.letter_sha256
        from app.applications a join app.drafts d on d.user_id = a.user_id and d.id = a.current_draft_id
        where a.user_id = candidate and a.id = $1 and d.id = $2 and d.letter_object_key is not null
        union all
        select f.object_key, f.byte_size, f.sha256
        from app.applications a join app.draft_documents s on s.user_id = a.user_id and s.application_id = a.id
            and s.draft_id = a.current_draft_id
        join app.documents f on f.user_id = s.user_id and f.id = s.document_id and f.status = 'ready'
        where a.user_id = candidate and a.id = $1 and f.id = $2
        limit 1;
        if not found then return; end if;
    end if;

    if storage_subject is not null then
        insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
        values (candidate, storage_subject, 'candidate-files', asset.key, 'read', clock_timestamp() + interval '2 minutes');
    end if;
    return query select case when storage_subject is null then null else asset.key end, asset.size, asset.digest;
end;
$$;

commit;
