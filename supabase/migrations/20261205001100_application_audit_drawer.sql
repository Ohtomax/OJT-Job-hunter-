begin;

grant ojt_review_executor to current_user with admin option;
grant create on schema app to ojt_review_executor;
grant select (adapter_id, external_key) on app.listing_sources to ojt_api;
grant select (requires_distinct_vacancy_review) on app.opportunities to ojt_api;
grant select (id, attachment_manifest) on app.dispatches to ojt_review_executor;

create function app.sent_file_refs(application_id uuid)
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select coalesce(jsonb_agg(jsonb_build_object(
        'file_id', f.value->'file_id', 'kind', f.value->'kind', 'filename', f.value->'filename',
        'media_type', f.value->'media_type', 'size_bytes', f.value->'size_bytes', 'sha256', f.value->'sha256'
    ) order by f.ordinality), '[]'::jsonb)
    from app.dispatches s
    cross join lateral jsonb_array_elements(s.attachment_manifest) with ordinality as f(value, ordinality)
    where s.user_id = app.candidate_subject() and s.application_id = $1 and s.state = 'accepted';
$$;

create function app.authorize_drawer_file(application_id uuid, file_id uuid, storage_subject uuid)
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
        where a.user_id = candidate and a.id = $1 and d.id = $2 and d.letter_object_key is not null;
        if not found then return; end if;
    end if;

    if storage_subject is not null then
        insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
        values (candidate, storage_subject, 'candidate-files', asset.key, 'read', clock_timestamp() + interval '2 minutes');
    end if;
    return query select case when storage_subject is null then null else asset.key end, asset.size, asset.digest;
end;
$$;

alter function app.sent_file_refs(uuid) owner to ojt_review_executor;
alter function app.authorize_drawer_file(uuid, uuid, uuid) owner to ojt_review_executor;
revoke execute on function app.sent_file_refs(uuid), app.authorize_drawer_file(uuid, uuid, uuid) from public;
grant execute on function app.sent_file_refs(uuid), app.authorize_drawer_file(uuid, uuid, uuid) to ojt_api;
revoke create on schema app from ojt_review_executor;
revoke ojt_review_executor from current_user;

commit;
