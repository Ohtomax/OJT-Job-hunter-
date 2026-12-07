begin;

-- A new revision can add requirements while retaining recorded requirements for the same posting.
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
    requirements := coalesce(packet->'document_requirements',
        case when same_source then context->'draft'->'document_requirements' end, '[]');
    if not app.valid_document_requirements(requirements, source->>'description')
        or (same_source and not (requirements @> coalesce(context->'draft'->'document_requirements', '[]'))) then
        return 'invalid_documents';
    end if;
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

commit;
