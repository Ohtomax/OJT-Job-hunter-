begin;

grant select (user_id, id, application_id, category, purpose, status, original_filename, byte_size, created_at)
    on app.documents to ojt_tailoring_executor, ojt_review_executor;
grant select, insert on app.draft_documents to ojt_tailoring_executor, ojt_review_executor;
grant select (user_id, application_id, id, document_requirements, document_review_required)
    on app.drafts to ojt_tailoring_executor;
grant select (byte_size) on app.cv_versions to ojt_tailoring_executor;

create policy tailor_eligible_documents on app.documents for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])) and purpose = 'submission' and status = 'ready');
create policy review_own_documents on app.documents for select to ojt_review_executor
    using (user_id = (select app.candidate_subject()));
create policy tailoring_draft_document_context on app.drafts for select to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])));
create policy tailor_insert_document_selections on app.draft_documents to ojt_tailoring_executor
    using (user_id = (select app.worker_subject(array['tailor'])))
    with check (user_id = (select app.worker_subject(array['tailor'])) and selected_by = 'ai');
create policy review_owned_document_selections on app.draft_documents to ojt_review_executor
    using (user_id = (select app.candidate_subject())) with check (user_id = (select app.candidate_subject()));

create function app.valid_document_requirements(requirements jsonb, description text)
returns boolean
language plpgsql immutable
set search_path = pg_catalog
as $$
begin
    if jsonb_typeof(requirements) is distinct from 'array' then return false; end if;
    return jsonb_array_length(requirements) <= 30 and not exists (
        select from jsonb_array_elements(requirements) r
        where not coalesce(jsonb_typeof(r) = 'object' and length(r->>'id') between 1 and 100
            and length(r->>'source_quote') between 1 and 1000 and length(r->>'label') between 1 and 120
            and strpos(description, r->>'source_quote') > 0, false)
    ) and jsonb_array_length(requirements) = (select count(distinct r->>'id') from jsonb_array_elements(requirements) r);
end;
$$;

create function app.resolve_draft_documents(owner_id uuid, application_id uuid, previous_draft uuid,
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

create function app.insert_draft_documents(owner_id uuid, application_id uuid, draft_id uuid, selections jsonb)
returns void
language sql
set search_path = pg_catalog
as $$
    insert into app.draft_documents(user_id, application_id, draft_id, document_id, position, requirement_id,
        selected_by, selection_reason)
    select owner_id, application_id, draft_id, (s.value->>'document_id')::uuid, (s.ordinality - 1)::smallint,
        s.value->>'requirement_id', s.value->>'selected_by', s.value->>'selection_reason'
    from jsonb_array_elements(selections) with ordinality s(value, ordinality);
$$;

revoke execute on function app.valid_document_requirements(jsonb, text),
    app.resolve_draft_documents(uuid, uuid, uuid, jsonb, jsonb, boolean, bigint),
    app.insert_draft_documents(uuid, uuid, uuid, jsonb) from public;
grant execute on function app.valid_document_requirements(jsonb, text),
    app.resolve_draft_documents(uuid, uuid, uuid, jsonb, jsonb, boolean, bigint),
    app.insert_draft_documents(uuid, uuid, uuid, jsonb) to ojt_tailoring_executor, ojt_review_executor;

create or replace function app.open_tailoring()
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select jsonb_build_object('full_name', p.full_name, 'cv', c.structured_cv, 'source', a.source_snapshot,
        'match', a.match_evidence, 'documents', coalesce((
            select jsonb_agg(jsonb_build_object('id', d.id, 'category', d.category, 'filename', d.original_filename)
                order by d.category, d.created_at desc, d.id desc)
            from (select f.id, f.category, f.original_filename, f.created_at,
                row_number() over (partition by category order by created_at desc, id desc) as rank
                from app.documents f where f.user_id = a.user_id and f.status = 'ready' and f.purpose = 'submission'
                    and (f.application_id is null or f.application_id = a.id)) d where d.rank <= 2
        ), '[]'::jsonb), 'requires_pdf', coalesce(a.source_snapshot->>'application_method' = 'direct_email'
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

create or replace function app.complete_tailoring(draft_id uuid, packet jsonb, expected_full_name text, letter_digest bytea, letter_size bigint)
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
    requirements jsonb := coalesce(packet->'document_requirements', '[]');
    selections jsonb := coalesce(packet->'documents', '[]');
    review_required boolean;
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
    if not app.valid_document_requirements(requirements, application.source_snapshot->>'description') then
        raise invalid_parameter_value using message = 'Invalid document requirements';
    end if;
    selections := app.resolve_draft_documents(application.user_id, application.id, null, requirements, selections,
        true, coalesce(letter_size, 0));
    review_required := jsonb_array_length(requirements) > 0;
    if review_required and jsonb_array_length(requirements) > jsonb_array_length(selections) then
        flags := array_append(flags, 'required_documents_missing');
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
        if not review_required and cardinality(flags) = 0 and application.hold_reason is null
            and application.rule_snapshot->>'mode' = 'auto_send' then next_workflow := 'queued'; end if;
    elsif selected.application_method = 'external_portal' then
        if nullif(btrim(packet->>'cover_letter_text'), '') is not null
            and cardinality(array_remove(flags, 'unknown_portal_answers')) = 0 then next_workflow := 'portal_ready'; end if;
    else
        flags := array_prepend('missing_destination', flags);
    end if;

    if next_workflow = 'needs_review' then reason := coalesce(flags[1], case when review_required then 'ojt_document_review' end, application.hold_reason); end if;
    insert into app.drafts (id, user_id, application_id, revision, cv_version_id, source_id, source_snapshot,
        template_version, model_version, recipient, subject, body_text, cover_letter_text, portal_answers, claim_citations,
        review_flags, letter_object_key, letter_filename, letter_sha256, letter_size, created_by, document_review_required, document_requirements)
    values (draft_id, application.user_id, application.id, 1, application.cv_version_id, application.selected_source_id,
        application.source_snapshot, 'cited-packet-v1', packet->>'model_version', packet->>'recipient', packet->>'subject',
        packet->>'body_text', packet->>'cover_letter_text', packet->'portal_answers', packet->'claim_citations', flags,
        letter_path, case when letter_path is not null then 'cover-letter.pdf' end, letter_digest, letter_size, 'worker', review_required, requirements);
    perform app.insert_draft_documents(application.user_id, application.id, draft_id, selections);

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

create or replace function app.save_candidate_draft(application_id uuid, expected bigint, selected_source uuid, draft_id uuid,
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
    previous_draft uuid;
    same_source boolean;
    requirements jsonb;
    selections jsonb;
    review_required boolean;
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
    same_source := coalesce(source->>'id' = context->'draft'->>'source_id'
        and source->>'content_hash' = context->'draft'->'source_snapshot'->>'content_hash', false);
    previous_draft := case when same_source then (context->'draft'->>'id')::uuid end;
    requirements := case when same_source and coalesce(jsonb_array_length(context->'draft'->'document_requirements'), 0) > 0
        then context->'draft'->'document_requirements' else coalesce(packet->'document_requirements', '[]') end;
    if not app.valid_document_requirements(requirements, source->>'description') then return 'invalid_documents'; end if;
    selections := app.resolve_draft_documents(candidate, application_id, previous_draft, requirements,
        nullif(packet->'documents', 'null'::jsonb), false, coalesce(letter_size, 0));
    if selections is null or (source->>'application_method' <> 'direct_email' and jsonb_array_length(selections) > 0)
        then return 'invalid_documents'; end if;
    review_required := jsonb_array_length(requirements) > 0 or jsonb_array_length(selections) > 0
        or (same_source and coalesce((context->'draft'->>'document_review_required')::boolean, false));
    if (select count(*) from jsonb_array_elements(selections) s where s->>'requirement_id' is not null)
        < jsonb_array_length(requirements) then flags := array_append(flags, 'required_documents_missing'); end if;
    if source->>'application_method' = 'external_portal' and nullif(btrim(packet->>'cover_letter_text'), '') is not null
        and flags <@ array['candidate_authored','unknown_portal_answers']::text[] then next_state := 'portal_ready'; end if;
    select coalesce(max(d.revision), 0) + 1 into draft_revision from app.drafts d where d.user_id = candidate and d.application_id = $1;
    insert into app.drafts (user_id, id, application_id, revision, cv_version_id, source_id, source_snapshot,
        template_version, recipient, subject, body_text, cover_letter_text, portal_answers, claim_citations, review_flags,
        letter_object_key, letter_filename, letter_sha256, letter_size, created_by, document_review_required, document_requirements)
    select candidate, draft_id, a.id, draft_revision, a.cv_version_id, selected_source, source, 'candidate-draft-v1',
        packet->>'recipient', packet->>'subject', packet->>'body_text', packet->>'cover_letter_text', packet->'portal_answers',
        packet->'claim_citations', flags, path, case when path is not null then 'cover-letter.pdf' end, letter_digest, letter_size, 'candidate', review_required, requirements
    from app.applications a where a.user_id = candidate and a.id = $1;
    perform app.insert_draft_documents(candidate, application_id, draft_id, selections);
    update app.applications a set selected_source_id = selected_source, current_draft_id = draft_id, approved_draft_id = null,
        workflow = next_state, hold_reason = case when next_state = 'needs_review' then coalesce((array_remove(flags, 'candidate_authored'))[1], case when review_required then 'ojt_document_review' end) end
    where a.user_id = candidate and a.id = $1;
    return 'ok';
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
begin
    perform from app.applications a where a.user_id = candidate and a.id = $1 for update;
    context := app.review_context(application_id, expected, null, 'approve', draft_id);
    if context->>'result' <> 'ok' then return context->>'result'; end if;
    if context->'source'->>'content_hash' is distinct from expected_source_hash
        or context->'draft'->'source_snapshot'->>'content_hash' is distinct from expected_source_hash
        or context->>'full_name' is distinct from expected_full_name then return 'source'; end if;
    if context->>'requires_distinct_vacancy' = 'true' and confirm_distinct is distinct from true then return 'distinct'; end if;
    if context->'draft'->>'document_review_required' = 'true' then return 'document_delivery_unavailable'; end if;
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

commit;
