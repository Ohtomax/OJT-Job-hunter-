begin;

drop trigger profiles_advance_row_version on app.profiles;
create trigger profiles_advance_row_version before update on app.profiles for each row
    when ((old.full_name, old.time_zone, old.daily_email_cap, old.active_cv_version_id, old.version)
        is distinct from (new.full_name, new.time_zone, new.daily_email_cap, new.active_cv_version_id, new.version))
    execute function app.advance_row_version();

create role ojt_dispatch_executor nologin;
grant ojt_dispatch_executor, ojt_queue_executor to current_user with admin option;
grant usage, create on schema app to ojt_dispatch_executor;
grant create on schema app to ojt_queue_executor;
grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz) to ojt_dispatch_executor;

create function app.dispatch_quota_window(at_time timestamptz, current_zone text,
    saved_start timestamptz, saved_end timestamptz, saved_zone text)
returns table (window_start timestamptz, window_end timestamptz, window_zone text)
language plpgsql stable
set search_path = pg_catalog
as $$
declare
    earliest_reset timestamptz;
    transition_midnight date;
    transition_end timestamptz;
    local_date date;
begin
    if saved_start <= at_time and at_time < saved_end then
        return query select saved_start, saved_end, saved_zone;
        return;
    end if;
    if saved_end <= at_time and saved_zone <> current_zone then
        earliest_reset := saved_end + interval '24 hours';
        transition_midnight := (earliest_reset at time zone current_zone)::date;
        transition_end := transition_midnight::timestamp at time zone current_zone;
        if transition_end < earliest_reset then
            transition_end := (transition_midnight + 1)::timestamp at time zone current_zone;
        end if;
        if at_time < transition_end then
            return query select saved_end, transition_end, current_zone;
            return;
        end if;
    end if;
    local_date := (at_time at time zone current_zone)::date;
    return query select local_date::timestamp at time zone current_zone,
        (local_date + 1)::timestamp at time zone current_zone, current_zone;
end;
$$;
revoke execute on function app.dispatch_quota_window(timestamptz, text, timestamptz, timestamptz, text) from public;
grant execute on function app.dispatch_quota_window(timestamptz, text, timestamptz, timestamptz, text) to ojt_dispatch_executor;

grant update (payload) on app.jobs to ojt_queue_executor;
create function app.defer_dispatch_admission(reason text, next_check timestamptz, application_version bigint)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with deferred as (
        update app.jobs j
        set state = 'pending', available_at = greatest(next_check, clock_timestamp()), attempts = j.attempts - 1,
            lease_token = null, lease_until = null, last_error_code = reason,
            payload = j.payload || jsonb_build_object('application_version', application_version)
        from app.attached_job() lease
        where j.id = lease.id and j.lease_token = lease.lease_token and j.lease_until > clock_timestamp()
            and lease.kind = 'dispatch' and reason in ('daily_cap','send_stagger','gmail_reauth')
            and next_check is not null and application_version > 0 and j.attempts > 0
        returning j.id
    ) select exists (select from deferred);
$$;
alter function app.defer_dispatch_admission(text, timestamptz, bigint) owner to ojt_queue_executor;
revoke execute on function app.defer_dispatch_admission(text, timestamptz, bigint) from public;
grant execute on function app.defer_dispatch_admission(text, timestamptz, bigint) to ojt_dispatch_executor;
revoke create on schema app from ojt_queue_executor;
revoke ojt_queue_executor from current_user;

grant select (user_id, time_zone, daily_email_cap, quota_window_start, quota_window_end, quota_zone, next_send_at),
    update (quota_window_start, quota_window_end, quota_zone, next_send_at) on app.profiles to ojt_dispatch_executor;
grant select (user_id, id, mailbox_email, version, state, scopes), update (state) on app.gmail_connections to ojt_dispatch_executor;
grant select (user_id, id, version, enabled, mode, daily_email_cap), update (enabled) on app.rules to ojt_dispatch_executor;
grant select (user_id, id, requires_distinct_vacancy_review), update (version) on app.opportunities to ojt_dispatch_executor;
grant select (user_id, id, opportunity_id, application_method, recruiter_email, subject_template, cover_letter_required,
    instructions, availability, expires_at, is_current, content_sha256), update (version) on app.listing_sources to ojt_dispatch_executor;
grant select on app.applications, app.drafts, app.dispatches to ojt_dispatch_executor;
grant update (workflow, hold_reason, approved_draft_id) on app.applications to ojt_dispatch_executor;
grant select (user_id, id, parse_state, object_key, original_filename, media_type, sha256, byte_size)
    on app.cv_versions to ojt_dispatch_executor;
grant insert, update (state, attempt_no, handoff_at, charge_window_start, charge_window_end, charge_zone, jitter_seconds, last_error_code)
    on app.dispatches to ojt_dispatch_executor;

do $$
declare relation text;
begin
    foreach relation in array array['profiles','gmail_connections','rules','opportunities','listing_sources','applications','drafts','cv_versions','dispatches'] loop
        execute format($policy$create policy dispatch_executor_reads on app.%I for select to ojt_dispatch_executor
            using (user_id = (select app.worker_subject(array['dispatch'])))$policy$, relation);
    end loop;
    foreach relation in array array['gmail_connections','rules','opportunities','listing_sources'] loop
        execute format($policy$create policy dispatch_executor_locks on app.%I for update to ojt_dispatch_executor
            using (user_id = (select app.worker_subject(array['dispatch']))) with check (false)$policy$, relation);
    end loop;
    foreach relation in array array['profiles','applications','dispatches'] loop
        execute format($policy$create policy dispatch_executor_updates on app.%I for update to ojt_dispatch_executor
            using (user_id = (select app.worker_subject(array['dispatch'])))
            with check (user_id = (select app.worker_subject(array['dispatch'])))$policy$, relation);
    end loop;
end;
$$;
create policy dispatch_executor_creates on app.dispatches for insert to ojt_dispatch_executor
    with check (state = 'in_flight' and user_id = (select app.worker_subject(array['dispatch'])));

create function app.dispatch_artifacts(owner_id uuid, revision_id uuid)
returns jsonb
language sql stable
set search_path = pg_catalog
as $$
    select jsonb_build_array(jsonb_build_object('kind', 'cv', 'file_id', c.id, 'object_key', c.object_key,
        'filename', c.original_filename, 'media_type', c.media_type, 'size_bytes', c.byte_size, 'sha256', encode(c.sha256,'hex')))
        || case when d.letter_object_key is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
            'kind', 'cover_letter', 'file_id', d.id, 'object_key', d.letter_object_key, 'filename', d.letter_filename,
            'media_type', 'application/pdf', 'size_bytes', d.letter_size, 'sha256', encode(d.letter_sha256,'hex'))) end
    from app.drafts d join app.cv_versions c on c.user_id = d.user_id and c.id = d.cv_version_id and c.parse_state = 'ready'
    where d.user_id = owner_id and d.id = revision_id;
$$;
revoke execute on function app.dispatch_artifacts(uuid, uuid) from public;
grant execute on function app.dispatch_artifacts(uuid, uuid) to ojt_dispatch_executor;

create function app.admit_dispatch(expected_mailbox uuid, mailbox_revision bigint, verified_artifacts jsonb, payload_digest bytea)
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
    elsif application.approved_draft_id is distinct from packet.id and (sending_rule.mode <> 'auto_send'
        or application.match_evidence->>'empty_requirement_set' = 'true') then reason := 'approval_required';
    elsif exists (select from unnest(packet.review_flags) f where f not in ('candidate_authored','distinct_vacancy_review')) then
        reason := 'review_unresolved';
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

alter function app.admit_dispatch(uuid, bigint, jsonb, bytea) owner to ojt_dispatch_executor;
revoke execute on function app.admit_dispatch(uuid, bigint, jsonb, bytea) from public;
grant execute on function app.admit_dispatch(uuid, bigint, jsonb, bytea) to ojt_dispatch;
revoke create on schema app from ojt_dispatch_executor;
revoke ojt_dispatch_executor from current_user;

commit;
