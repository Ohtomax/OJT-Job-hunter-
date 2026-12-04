begin;

create view app.application_rows with (security_invoker = true) as
select a.user_id, a.id, a.version, o.company, o.title as role,
    coalesce(platforms.items, '{}') as platforms, s.application_method as method,
    a.rule_id, a.match_score, a.workflow as workflow_state, coalesce(a.status_override, a.derived_status) as status,
    a.status_override, a.applied_at, due.instant as follow_up_due_at,
    case when due.instant is null then 'none'
        when (due.instant at time zone p.time_zone)::date < (statement_timestamp() at time zone p.time_zone)::date then 'overdue'
        when (due.instant at time zone p.time_zone)::date = (statement_timestamp() at time zone p.time_zone)::date then 'today'
        else 'upcoming' end as due,
    a.created_at, coalesce(d.review_flags, '{}') as review_flags, a.hold_reason
from app.applications a join app.profiles p on p.user_id = a.user_id
join app.opportunities o on o.user_id = a.user_id and o.id = a.opportunity_id
join app.listing_sources s on s.user_id = a.user_id and s.id = a.selected_source_id
left join app.drafts d on d.user_id = a.user_id and d.id = a.current_draft_id
left join lateral (select array_agg(distinct l.platform order by l.platform) as items from app.listing_sources l
    where l.user_id = a.user_id and l.opportunity_id = a.opportunity_id) platforms on true
left join lateral (select min(i.due_at) as instant from app.action_items i
    where i.user_id = a.user_id and i.application_id = a.id and not i.done) due on true;
grant select on app.application_rows to ojt_api;

create role ojt_review_executor nologin;
grant ojt_review_executor to current_user with admin option;
grant usage, create on schema app to ojt_review_executor;
grant execute on function app.candidate_subject() to ojt_review_executor;
grant select on app.applications, app.listing_sources, app.drafts to ojt_review_executor;
grant select (user_id, full_name) on app.profiles to ojt_review_executor;
grant select (user_id, id, object_key, byte_size, sha256, parse_state, structured_cv) on app.cv_versions to ojt_review_executor;
grant select (user_id, id, requires_distinct_vacancy_review) on app.opportunities to ojt_review_executor;
grant select (user_id, id, enabled, version) on app.rules to ojt_review_executor;
grant select (user_id, application_id, draft_id, state) on app.dispatches to ojt_review_executor;
grant update (workflow, hold_reason, current_draft_id, approved_draft_id, selected_source_id)
    on app.applications to ojt_review_executor;
grant select (user_id, service_auth_uid, object_key, operation, expires_at), insert on app.storage_grants to ojt_review_executor;
grant insert on app.drafts, app.jobs to ojt_review_executor;

do $$
declare relation text;
begin
    foreach relation in array array['profiles','cv_versions','opportunities','listing_sources','rules','dispatches','drafts','applications','storage_grants'] loop
        execute format('create policy review_own_rows on app.%I for select to ojt_review_executor
            using (user_id = (select app.candidate_subject()))', relation);
    end loop;
end;
$$;
create policy review_own_update on app.applications for update to ojt_review_executor
    using (user_id = (select app.candidate_subject())) with check (user_id = (select app.candidate_subject()));
create policy review_own_draft on app.drafts for insert to ojt_review_executor
    with check (user_id = (select app.candidate_subject()) and created_by = 'candidate');
create policy review_own_dispatch_job on app.jobs for insert to ojt_review_executor
    with check (user_id = (select app.candidate_subject()) and kind = 'dispatch');
create policy review_own_storage_grant on app.storage_grants for insert to ojt_review_executor
    with check (user_id = (select app.candidate_subject()) and job_id is null and operation in ('read', 'create'));

create function app.review_context(application_id uuid, expected bigint, source_id uuid, operation text, requested_draft uuid)
returns jsonb
language plpgsql stable security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    application app.applications;
    source app.listing_sources;
    packet app.drafts;
    previous_worker app.drafts;
    full_name text;
    structured_cv jsonb;
    distinct_review boolean;
    rule_current boolean;
    prepared_source jsonb;
    conflicts jsonb;
    dispatch_state text;
begin
    select a.* into application from app.applications a where a.user_id = candidate and a.id = $1;
    if not found then return jsonb_build_object('result', 'missing'); end if;
    if application.version <> expected then return jsonb_build_object('result', 'version'); end if;
    if (operation = 'edit' and application.workflow not in ('needs_review','portal_ready'))
        or (operation = 'approve' and (application.workflow <> 'needs_review' or requested_draft is null
            or application.current_draft_id is distinct from requested_draft)) or operation not in ('edit','approve') then
        return jsonb_build_object('result', 'state');
    end if;

    select s.* into source from app.listing_sources s where s.user_id = candidate
        and s.opportunity_id = application.opportunity_id and s.id = coalesce($3, application.selected_source_id)
        and s.is_current and s.availability <> 'closed' and (s.expires_at is null or s.expires_at > statement_timestamp());
    if source.id is null then return jsonb_build_object('result', 'source'); end if;
    if operation = 'approve' and source.application_method is distinct from 'direct_email' then
        return jsonb_build_object('result', 'state');
    end if;
    select d.* into packet from app.drafts d where d.user_id = candidate and d.application_id = $1
        and d.id = application.current_draft_id;
    select d.* into previous_worker from app.drafts d where d.user_id = candidate and d.application_id = $1
        and d.created_by = 'worker' order by d.revision limit 1;
    select coalesce(jsonb_agg(jsonb_build_array(s.id, encode(s.content_sha256, 'hex')) order by s.id), '[]') into conflicts
    from app.listing_sources s where source.application_method = 'direct_email' and s.application_method = 'direct_email'
        and s.user_id = candidate and s.opportunity_id = source.opportunity_id and s.id <> source.id and s.is_current
        and s.availability <> 'closed' and (s.expires_at is null or s.expires_at > statement_timestamp())
        and (lower(s.recruiter_email), s.subject_template, s.cover_letter_required, s.instructions->>'letter_format')
            is distinct from (lower(source.recruiter_email), source.subject_template,
                source.cover_letter_required, source.instructions->>'letter_format');
    if operation = 'approve' and conflicts <> '[]'::jsonb and
        (packet.source_snapshot->>'candidate_selected_source' is distinct from 'true'
            or packet.source_snapshot->'conflicts' is distinct from conflicts) then
        return jsonb_build_object('result', 'source_conflict');
    end if;
    select r.state into dispatch_state from app.dispatches r where r.user_id = candidate and r.application_id = $1;
    if dispatch_state in ('accepted','unknown','in_flight') or (operation = 'approve' and dispatch_state is not null) then
        return jsonb_build_object('result', 'state');
    end if;
    if dispatch_state = 'nonaccepted' and source.application_method is distinct from 'external_portal' then
        return jsonb_build_object('result', 'state');
    end if;
    select p.full_name into full_name from app.profiles p where p.user_id = candidate;
    select c.structured_cv into structured_cv from app.cv_versions c where c.user_id = candidate
        and c.id = application.cv_version_id and c.parse_state = 'ready';
    select o.requires_distinct_vacancy_review into distinct_review from app.opportunities o
        where o.user_id = candidate and o.id = application.opportunity_id;
    select exists (select from app.rules r where r.user_id = candidate and r.id = application.rule_id
        and r.enabled and r.version = application.rule_version) into rule_current;
    prepared_source := jsonb_build_object('id', source.id, 'version', source.version::text, 'title', source.title,
        'company', source.company, 'platform', source.platform, 'listing_url', source.listing_url,
        'description', source.description, 'location', source.location, 'work_mode', source.work_mode,
        'application_method', source.application_method, 'recruiter_email', source.recruiter_email,
        'portal_url', source.portal_url, 'subject_template', source.subject_template,
        'cover_letter_required', source.cover_letter_required, 'instructions', source.instructions,
        'content_hash', encode(source.content_sha256, 'hex'), 'conflicts', conflicts);
    return jsonb_build_object('result', 'ok', 'full_name', full_name, 'cv', structured_cv, 'source', prepared_source,
        'requires_distinct_vacancy', distinct_review, 'rule_current', rule_current, 'hold_reason', application.hold_reason,
        'draft', case when packet.id is not null then to_jsonb(packet) - 'user_id' - 'letter_object_key' - 'letter_sha256' end,
        'baseline', case when previous_worker.id is not null then jsonb_build_object('body_text', previous_worker.body_text,
            'cover_letter_text', previous_worker.cover_letter_text, 'claim_citations', previous_worker.claim_citations) end);
end;
$$;

create function app.reserve_review_pdf(application_id uuid, expected bigint, source_id uuid, draft_id uuid,
    storage_subject uuid, expected_source_hash text)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    context jsonb := app.review_context(application_id, expected, source_id, 'edit', null);
    path text;
begin
    if context->>'result' is distinct from 'ok' or context->'source'->>'content_hash' is distinct from expected_source_hash
        or context->'source'->>'application_method' is distinct from 'direct_email'
        or context->'source'->>'cover_letter_required' is distinct from 'true'
        or context->'source'->'instructions'->>'letter_format' = 'inline' then return null; end if;
    path := concat(app.candidate_subject(), '/letters/', application_id, '/', draft_id, '/cover-letter.pdf');
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    select app.candidate_subject(), storage_subject, 'candidate-files', path, verb, clock_timestamp() + interval '2 minutes'
    from unnest(array['create','read']) as verb;
    return path;
end;
$$;

create function app.authorize_review_files(application_id uuid, expected bigint, draft_id uuid, storage_subject uuid)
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
        select c.object_key, c.byte_size, c.sha256 from app.drafts d
        join app.cv_versions c on c.user_id = d.user_id and c.id = d.cv_version_id and c.parse_state = 'ready'
        where d.user_id = candidate and d.application_id = $1 and d.id = $3
        union all
        select d.letter_object_key, d.letter_size, d.letter_sha256 from app.drafts d
        where d.user_id = candidate and d.application_id = $1 and d.id = $3 and d.letter_object_key is not null
    loop
        insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
        values (candidate, storage_subject, 'candidate-files', asset.object_key, 'read', clock_timestamp() + interval '2 minutes');
        return query select asset.object_key, asset.byte_size, asset.sha256;
    end loop;
end;
$$;

create function app.save_candidate_draft(application_id uuid, expected bigint, selected_source uuid, draft_id uuid,
    expected_full_name text, expected_source_hash text, packet jsonb, letter_digest bytea, letter_size bigint)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    context jsonb;
    draft_revision integer;
    source jsonb;
    flags text[];
    path text;
    next_state text := 'needs_review';
begin
    perform from app.applications a where a.user_id = candidate and a.id = $1 for update;
    context := app.review_context(application_id, expected, selected_source, 'edit', null);
    if context->>'result' <> 'ok' then return context->>'result'; end if;
    source := context->'source';
    if source->>'content_hash' is distinct from expected_source_hash or context->>'full_name' is distinct from expected_full_name then
        return 'version';
    end if;
    if source->'conflicts' is distinct from packet->'conflicts' then return 'version'; end if;
    source := source || jsonb_build_object('candidate_selected_source', packet->'candidate_selected_source' = 'true'::jsonb);
    if source->>'application_method' is null then return 'source'; end if;
    flags := array(select jsonb_array_elements_text(packet->'review_flags'));
    if letter_digest is not null or letter_size is not null then
        path := concat(candidate, '/letters/', application_id, '/', draft_id, '/cover-letter.pdf');
        if octet_length(letter_digest) is distinct from 32 or letter_size is null or letter_size not between 1 and 1048576
            or not exists (select from app.storage_grants g where g.user_id = candidate and g.object_key = path
                and g.operation = 'create' and g.expires_at > clock_timestamp()) then return 'files'; end if;
    end if;
    if source->>'application_method' = 'external_portal' and nullif(btrim(packet->>'cover_letter_text'), '') is not null
        and flags <@ array['candidate_authored','unknown_portal_answers']::text[] then next_state := 'portal_ready'; end if;
    select coalesce(max(d.revision), 0) + 1 into draft_revision from app.drafts d where d.user_id = candidate and d.application_id = $1;
    insert into app.drafts (user_id, id, application_id, revision, cv_version_id, source_id, source_snapshot,
        template_version, recipient, subject, body_text, cover_letter_text, portal_answers, claim_citations, review_flags,
        letter_object_key, letter_filename, letter_sha256, letter_size, created_by)
    select candidate, draft_id, a.id, draft_revision, a.cv_version_id, selected_source, source, 'candidate-draft-v1',
        packet->>'recipient', packet->>'subject', packet->>'body_text', packet->>'cover_letter_text', packet->'portal_answers',
        packet->'claim_citations', flags, path, case when path is not null then 'cover-letter.pdf' end, letter_digest, letter_size, 'candidate'
    from app.applications a where a.user_id = candidate and a.id = $1;
    update app.applications a set selected_source_id = selected_source, current_draft_id = draft_id, approved_draft_id = null,
        workflow = next_state, hold_reason = case when next_state = 'needs_review' then (array_remove(flags, 'candidate_authored'))[1] end
    where a.user_id = candidate and a.id = $1;
    return 'ok';
end;
$$;

create function app.approve_candidate_draft(application_id uuid, expected bigint, draft_id uuid, confirm_distinct boolean,
    expected_source_hash text, expected_full_name text)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    context jsonb;
    next_version bigint;
begin
    perform from app.applications a where a.user_id = candidate and a.id = $1 for update;
    context := app.review_context(application_id, expected, null, 'approve', draft_id);
    if context->>'result' <> 'ok' then return context->>'result'; end if;
    if context->'source'->>'content_hash' is distinct from expected_source_hash
        or context->'draft'->'source_snapshot'->>'content_hash' is distinct from expected_source_hash
        or context->>'full_name' is distinct from expected_full_name then return 'source'; end if;
    if context->>'requires_distinct_vacancy' = 'true' and confirm_distinct is distinct from true then return 'distinct'; end if;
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

create function app.close_candidate_application(application_id uuid, expected bigint)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    application app.applications;
begin
    select a.* into application from app.applications a where a.user_id = candidate and a.id = $1 for update;
    if not found then return 'missing'; end if;
    if application.version <> expected then return 'version'; end if;
    if application.workflow not in ('draft_pending','needs_review','queued','portal_ready')
        or exists (select from app.dispatches d where d.user_id = candidate and d.application_id = $1 and d.state <> 'nonaccepted') then
        return 'state';
    end if;
    update app.applications a set workflow = 'closed', hold_reason = null, approved_draft_id = null
    where a.user_id = candidate and a.id = $1;
    return 'ok';
end;
$$;

alter function app.review_context(uuid, bigint, uuid, text, uuid) owner to ojt_review_executor;
alter function app.reserve_review_pdf(uuid, bigint, uuid, uuid, uuid, text) owner to ojt_review_executor;
alter function app.authorize_review_files(uuid, bigint, uuid, uuid) owner to ojt_review_executor;
alter function app.save_candidate_draft(uuid, bigint, uuid, uuid, text, text, jsonb, bytea, bigint) owner to ojt_review_executor;
alter function app.approve_candidate_draft(uuid, bigint, uuid, boolean, text, text) owner to ojt_review_executor;
alter function app.close_candidate_application(uuid, bigint) owner to ojt_review_executor;
revoke execute on function app.review_context(uuid, bigint, uuid, text, uuid), app.reserve_review_pdf(uuid, bigint, uuid, uuid, uuid, text),
    app.authorize_review_files(uuid, bigint, uuid, uuid), app.save_candidate_draft(uuid, bigint, uuid, uuid, text, text, jsonb, bytea, bigint),
    app.approve_candidate_draft(uuid, bigint, uuid, boolean, text, text), app.close_candidate_application(uuid, bigint) from public;
grant execute on function app.review_context(uuid, bigint, uuid, text, uuid), app.reserve_review_pdf(uuid, bigint, uuid, uuid, uuid, text),
    app.authorize_review_files(uuid, bigint, uuid, uuid), app.save_candidate_draft(uuid, bigint, uuid, uuid, text, text, jsonb, bytea, bigint),
    app.approve_candidate_draft(uuid, bigint, uuid, boolean, text, text), app.close_candidate_application(uuid, bigint) to ojt_api;
revoke create on schema app from ojt_review_executor;
revoke ojt_review_executor from current_user;

commit;
