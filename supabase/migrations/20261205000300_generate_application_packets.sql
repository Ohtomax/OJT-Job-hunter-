begin;

create role ojt_tailoring_executor nologin;
grant ojt_tailoring_executor to current_user with admin option;
grant usage, create on schema app to ojt_tailoring_executor;
grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz) to ojt_tailoring_executor;

revoke select on app.applications, app.drafts, app.cv_versions from ojt_tailoring;
grant select on app.applications to ojt_tailoring_executor;
grant update (workflow, hold_reason, current_draft_id) on app.applications to ojt_tailoring_executor;
grant select (user_id, full_name) on app.profiles to ojt_tailoring_executor;
grant select (user_id, id, parse_state, structured_cv) on app.cv_versions to ojt_tailoring_executor;
grant select (user_id, id, enabled, version, mode) on app.rules to ojt_tailoring_executor;
grant select (user_id, id, requires_distinct_vacancy_review) on app.opportunities to ojt_tailoring_executor;
grant select (user_id, id, opportunity_id, content_sha256, is_current, application_method, recruiter_email,
    subject_template, cover_letter_required, instructions, availability, expires_at) on app.listing_sources to ojt_tailoring_executor;
grant insert on app.drafts, app.jobs, app.storage_grants to ojt_tailoring_executor;
grant select (user_id, object_key, job_id, lease_token, expires_at, operation) on app.storage_grants to ojt_tailoring_executor;

create policy tailor_own_application on app.applications to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])))
    with check (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_identity on app.profiles for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_cv on app.cv_versions for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_rule on app.rules for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_opportunity on app.opportunities for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_sources on app.listing_sources for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_new_draft on app.drafts for insert to ojt_tailoring_executor
    with check (created_by = 'worker' and user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_new_dispatch on app.jobs for insert to ojt_tailoring_executor
    with check (kind = 'dispatch' and user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_own_grant on app.storage_grants for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])) and split_part(object_key, '/', 2) = 'letters');
create policy tailor_create_grant on app.storage_grants for insert to ojt_tailoring_executor
    with check (user_id = (select app.worker_subject(array['tailor'])) and job_id is not null
        and split_part(object_key, '/', 2) = 'letters' and operation in ('read', 'create'));

create function app.open_tailoring()
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select jsonb_build_object('full_name', p.full_name, 'cv', c.structured_cv, 'source', a.source_snapshot,
        'match', a.match_evidence, 'requires_pdf', coalesce(a.source_snapshot->>'application_method' = 'direct_email'
            and a.source_snapshot->>'cover_letter_required' = 'true'
            and a.source_snapshot->'instructions'->>'letter_format' is distinct from 'inline', false))
    from app.attached_job() lease
    join app.applications a on a.user_id = lease.user_id and a.id = (lease.payload->>'application_id')::uuid
        and a.version = (lease.payload->>'application_version')::bigint
    join app.profiles p on p.user_id = a.user_id
    join app.cv_versions c on c.user_id = a.user_id and c.id = a.cv_version_id and c.parse_state = 'ready'
    where lease.kind = 'tailor' and a.current_draft_id is null
        and (a.workflow = 'draft_pending' or (a.workflow = 'needs_review' and a.hold_reason = 'missing_destination'));
$$;

create function app.reserve_tailored_letter(draft_id uuid, storage_subject uuid)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    object_path text;
begin
    if lease.id is null or lease.kind <> 'tailor' or not app.lock_job(lease.id, lease.lease_token)
        or (app.open_tailoring()->>'requires_pdf') is distinct from 'true' then return null; end if;
    object_path := concat(lease.user_id, '/letters/', lease.payload->>'application_id', '/', draft_id, '/cover-letter.pdf');
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, job_id, lease_token, expires_at)
    select lease.user_id, storage_subject, 'candidate-files', object_path, grant_kind, lease.id, lease.lease_token,
        least(lease.lease_until, clock_timestamp() + interval '90 seconds')
    from unnest(array['create','read']) as grant_kind;
    return object_path;
end;
$$;

create function app.complete_tailoring(draft_id uuid, packet jsonb, expected_full_name text, letter_digest bytea, letter_size bigint)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    selected record;
    reason text;
    flags text[];
    next_workflow text := 'needs_review';
    letter_path text;
    version_after bigint;
    context jsonb;
begin
    if lease.id is null or lease.kind <> 'tailor' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    select a.* into application from app.applications a where a.user_id = lease.user_id
        and a.id = (lease.payload->>'application_id')::uuid
        and a.version = (lease.payload->>'application_version')::bigint for update;
    context := app.open_tailoring();
    if application.id is null or context is null then
        return app.finish_job(lease.id, lease.lease_token, null, null);
    end if;

    flags := array(select jsonb_array_elements_text(packet->'review_flags'));
    if letter_digest is not null or letter_size is not null then
        letter_path := concat(lease.user_id, '/letters/', application.id, '/', draft_id, '/cover-letter.pdf');
        if context->>'requires_pdf' <> 'true' or octet_length(letter_digest) is distinct from 32
            or letter_size is null or letter_size not between 1 and 1048576 or not exists (
                select from app.storage_grants g where g.user_id = lease.user_id and g.job_id = lease.id
                    and g.lease_token = lease.lease_token and g.object_key = letter_path and g.operation = 'create'
                    and g.expires_at > clock_timestamp()) then
            raise invalid_parameter_value using message = 'Letter storage reservation unavailable';
        end if;
    end if;

    select s.id, s.content_sha256, s.is_current, s.availability, s.expires_at, s.application_method,
        s.recruiter_email, s.subject_template, s.cover_letter_required, s.instructions
    into selected from app.listing_sources s where s.user_id = application.user_id
        and s.opportunity_id = application.opportunity_id and s.id = application.selected_source_id;
    if selected.id is null or not selected.is_current or selected.availability = 'closed'
        or selected.expires_at <= clock_timestamp()
        or encode(selected.content_sha256, 'hex') is distinct from application.source_snapshot->>'content_hash' then
        flags := array_append(flags, 'source_changed');
    end if;
    if (context->>'full_name') is distinct from expected_full_name then flags := array_append(flags, 'profile_changed'); end if;
    if selected.application_method = 'direct_email' then
        if exists (select from app.opportunities o where o.user_id = application.user_id and o.id = application.opportunity_id
            and o.requires_distinct_vacancy_review) then flags := array_prepend('distinct_vacancy_review', flags); end if;
        if exists (select from app.listing_sources s where s.user_id = application.user_id
            and s.opportunity_id = application.opportunity_id and s.id <> selected.id and s.is_current
            and s.availability <> 'closed' and (s.expires_at is null or s.expires_at > clock_timestamp())
            and s.application_method = 'direct_email'
            and (lower(s.recruiter_email), s.subject_template, s.cover_letter_required, s.instructions->>'letter_format')
                is distinct from (lower(selected.recruiter_email), selected.subject_template,
                    selected.cover_letter_required, selected.instructions->>'letter_format')) then
            flags := array_append(flags, 'source_conflict');
        end if;
        if context->>'requires_pdf' = 'true' and letter_path is null and not ('letter_pdf_unavailable' = any(flags)) then
            flags := array_append(flags, 'letter_pdf_unavailable');
        end if;
        if not exists (select from app.rules r where r.user_id = application.user_id and r.id = application.rule_id
            and r.enabled and r.version = application.rule_version) then flags := array_append(flags, 'rule_changed'); end if;
        if packet->>'recipient' is distinct from selected.recruiter_email or nullif(btrim(packet->>'subject'), '') is null
            or nullif(btrim(packet->>'body_text'), '') is null then flags := array_append(flags, 'incomplete_packet'); end if;
        if cardinality(flags) = 0 and application.hold_reason is null
            and application.rule_snapshot->>'mode' = 'auto_send' then next_workflow := 'queued'; end if;
    elsif selected.application_method = 'external_portal' then
        if nullif(btrim(packet->>'cover_letter_text'), '') is not null
            and cardinality(array_remove(flags, 'unknown_portal_answers')) = 0 then next_workflow := 'portal_ready'; end if;
    else
        flags := array_prepend('missing_destination', flags);
    end if;

    if next_workflow = 'needs_review' then reason := coalesce(flags[1], application.hold_reason); end if;
    insert into app.drafts (id, user_id, application_id, revision, cv_version_id, source_id, source_snapshot,
        template_version, model_version, recipient, subject, body_text, cover_letter_text, portal_answers, claim_citations,
        review_flags, letter_object_key, letter_filename, letter_sha256, letter_size, created_by)
    values (draft_id, application.user_id, application.id, 1, application.cv_version_id, application.selected_source_id,
        application.source_snapshot, 'cited-packet-v1', packet->>'model_version', packet->>'recipient', packet->>'subject',
        packet->>'body_text', packet->>'cover_letter_text', packet->'portal_answers', packet->'claim_citations', flags,
        letter_path, case when letter_path is not null then 'cover-letter.pdf' end, letter_digest, letter_size, 'worker');

    update app.applications a set workflow = next_workflow, hold_reason = reason, current_draft_id = draft_id
    where a.user_id = application.user_id and a.id = application.id returning version into version_after;
    if next_workflow = 'queued' then
        insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
        values (application.user_id, 'dispatch', concat(application.id, ':', draft_id),
            jsonb_build_object('application_id', application.id, 'application_version', version_after, 'draft_id', draft_id), clock_timestamp(), 5);
    end if;
    if not app.finish_job(lease.id, lease.lease_token, null, null) then
        raise serialization_failure using message = 'Tailoring lease changed';
    end if;
    return true;
end;
$$;

create function app.defer_tailoring()
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    retry_at timestamptz;
begin
    if lease.id is null or lease.kind <> 'tailor' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if lease.attempts < lease.max_attempts then
        retry_at := clock_timestamp() + make_interval(secs => least(300, 5 * power(2, lease.attempts - 1) + random() * 5));
    else
        update app.applications a set workflow = 'needs_review', hold_reason = coalesce(a.hold_reason, 'tailoring_unavailable')
        where a.user_id = lease.user_id and a.id = (lease.payload->>'application_id')::uuid
            and a.version = (lease.payload->>'application_version')::bigint and a.workflow = 'draft_pending';
    end if;
    return app.finish_job(lease.id, lease.lease_token, 'tailoring_unavailable', retry_at);
end;
$$;

alter function app.open_tailoring() owner to ojt_tailoring_executor;
alter function app.reserve_tailored_letter(uuid, uuid) owner to ojt_tailoring_executor;
alter function app.complete_tailoring(uuid, jsonb, text, bytea, bigint) owner to ojt_tailoring_executor;
alter function app.defer_tailoring() owner to ojt_tailoring_executor;
revoke execute on function app.open_tailoring(), app.reserve_tailored_letter(uuid, uuid),
    app.complete_tailoring(uuid, jsonb, text, bytea, bigint), app.defer_tailoring() from public;
grant execute on function app.open_tailoring(), app.reserve_tailored_letter(uuid, uuid),
    app.complete_tailoring(uuid, jsonb, text, bytea, bigint), app.defer_tailoring() to ojt_tailoring;
revoke create on schema app from ojt_tailoring_executor;
revoke ojt_tailoring_executor from current_user;

-- Reuse the Storage maintenance capability to clean up expired, unreferenced staging writes.
grant ojt_cv_sweep_executor to current_user with admin option;
grant select (user_id, letter_object_key) on app.drafts to ojt_cv_sweep_executor;
create policy file_sweep_find_letter_references on app.drafts for select to ojt_cv_sweep_executor using (true);
alter policy cv_sweep_grants on app.storage_grants to ojt_cv_sweep_executor
    using ((job_id is null and split_part(object_key, '/', 2) = 'cv') or split_part(object_key, '/', 2) = 'letters')
    with check (job_id is null and split_part(object_key, '/', 2) in ('cv', 'letters') and operation in ('read', 'delete'));

create or replace function app.claim_cv_upload_orphan(storage_subject uuid)
returns table (cleanup_id uuid, object_key text)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    reservation app.storage_grants;
begin
    select g.* into reservation from app.storage_grants g
    where g.operation = 'create' and g.expires_at <= clock_timestamp() - interval '2 minutes'
        and not exists (select from app.cv_versions c where c.user_id = g.user_id and c.object_key = g.object_key)
        and not exists (select from app.drafts d where d.user_id = g.user_id and d.letter_object_key = g.object_key)
        and not exists (select from app.storage_grants pending
            where pending.object_key = g.object_key and pending.operation in ('create','delete')
                and pending.expires_at > clock_timestamp())
    order by g.expires_at, g.id limit 1 for update skip locked;
    if not found then return; end if;

    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    values (reservation.user_id, storage_subject, reservation.bucket_id, reservation.object_key, 'read', now() + interval '2 minutes');

    return query
    insert into app.storage_grants as g (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    values (reservation.user_id, storage_subject, reservation.bucket_id, reservation.object_key, 'delete', now() + interval '2 minutes')
    returning g.id, g.object_key;
end;
$$;

create or replace function app.finish_cv_upload_orphan(cleanup_id uuid)
returns void
language sql security definer
set search_path = pg_catalog
as $$
    delete from app.storage_grants g using app.storage_grants witness
    where witness.id = cleanup_id and witness.operation = 'delete'
        and witness.expires_at > statement_timestamp() and g.object_key = witness.object_key
        and not exists (select from app.cv_versions c where c.user_id = g.user_id and c.object_key = g.object_key)
        and not exists (select from app.drafts d where d.user_id = g.user_id and d.letter_object_key = g.object_key);
$$;

revoke ojt_cv_sweep_executor from current_user;

commit;
