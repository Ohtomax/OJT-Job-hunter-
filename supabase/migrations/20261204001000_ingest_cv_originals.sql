begin;

create role ojt_cv_upload_executor nologin;
grant ojt_cv_upload_executor to current_user with admin option;
grant usage, create on schema app to ojt_cv_upload_executor;
grant execute on function app.candidate_subject() to ojt_cv_upload_executor;
grant select on app.cv_versions to ojt_cv_upload_executor;
grant insert on app.cv_versions, app.jobs to ojt_cv_upload_executor;
grant select, insert on app.storage_grants to ojt_cv_upload_executor;
grant update (expires_at) on app.storage_grants to ojt_cv_upload_executor;

create policy upload_cv_read on app.cv_versions for select to ojt_cv_upload_executor
    using (user_id = (select app.candidate_subject()));
create policy upload_cv_insert on app.cv_versions for insert to ojt_cv_upload_executor
    with check (user_id = (select app.candidate_subject()));
create policy upload_enqueue_parse on app.jobs for insert to ojt_cv_upload_executor
    with check (user_id = (select app.candidate_subject()) and kind = 'parse_cv');
create policy upload_exact_grant on app.storage_grants to ojt_cv_upload_executor
    using (user_id = (select app.candidate_subject()) and job_id is null)
    with check (user_id = (select app.candidate_subject()) and job_id is null);

create function app.cv_upload_digest(cv_id uuid)
returns bytea
language sql stable security definer
set search_path = pg_catalog
as $$
    select c.request_digest from app.cv_versions c where c.user_id = app.candidate_subject() and c.id = cv_id;
$$;

create function app.prepare_cv_upload(cv_id uuid, attempt_id uuid, storage_subject uuid, extension text)
returns text
language sql security definer
set search_path = pg_catalog
as $$
    insert into app.storage_grants (id, user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    select attempt_id, app.candidate_subject(), storage_subject, 'candidate-files',
        app.candidate_subject()::text || '/cv/' || cv_id::text || '/' || attempt_id::text || '/original.' || extension,
        'create', now() + interval '5 minutes'
    where extension in ('pdf', 'docx')
    returning object_key;
$$;

create function app.finalize_cv_upload(
    cv_id uuid, attempt_id uuid, filename text, mime text, size_bytes bigint, file_digest bytea, upload_digest bytea
)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    path text;
begin
    select g.object_key into path from app.storage_grants g
    where g.id = attempt_id and g.user_id = candidate and g.operation = 'create'
        and g.expires_at > clock_timestamp() and split_part(g.object_key, '/', 2) = 'cv'
        and split_part(g.object_key, '/', 3) = cv_id::text
        and g.object_key = candidate::text || '/cv/' || cv_id::text || '/' || attempt_id::text || '/'
            || case mime
                when 'application/pdf' then 'original.pdf'
                when 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' then 'original.docx'
            end
    for update;
    if not found then
        raise invalid_parameter_value using message = 'CV upload reservation is unavailable';
    end if;

    insert into app.cv_versions (user_id, id, original_filename, media_type, byte_size, object_key, sha256, request_digest)
    values (candidate, cv_id, filename, mime, size_bytes, path, file_digest, upload_digest)
    on conflict (user_id, id) do nothing;
    if not found then return false; end if;

    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (candidate, 'parse_cv', cv_id::text, jsonb_build_object('cv_version_id', cv_id), now(), 3);
    return true;
end;
$$;

create function app.prepare_cv_upload_cleanup(attempt_id uuid)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    reservation app.storage_grants;
begin
    select * into reservation from app.storage_grants g
    where g.id = attempt_id and g.user_id = candidate and g.operation = 'create'
        and split_part(g.object_key, '/', 2) = 'cv' for update;
    if not found or exists (
        select from app.cv_versions c where c.user_id = candidate and c.object_key = reservation.object_key
    ) then return null; end if;

    -- End the create reservation before granting deletion of an acknowledged orphan.
    update app.storage_grants
    set expires_at = greatest(created_at + interval '1 microsecond', least(expires_at, clock_timestamp()))
    where id = attempt_id;
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    select candidate, reservation.service_auth_uid, reservation.bucket_id, reservation.object_key, verb,
        now() + interval '2 minutes'
    from unnest(array['read','delete']) as authorized(verb);
    return reservation.object_key;
end;
$$;

alter function app.cv_upload_digest(uuid) owner to ojt_cv_upload_executor;
alter function app.prepare_cv_upload(uuid, uuid, uuid, text) owner to ojt_cv_upload_executor;
alter function app.finalize_cv_upload(uuid, uuid, text, text, bigint, bytea, bytea) owner to ojt_cv_upload_executor;
alter function app.prepare_cv_upload_cleanup(uuid) owner to ojt_cv_upload_executor;
revoke execute on function app.cv_upload_digest(uuid), app.prepare_cv_upload(uuid, uuid, uuid, text),
    app.finalize_cv_upload(uuid, uuid, text, text, bigint, bytea, bytea),
    app.prepare_cv_upload_cleanup(uuid) from public;
grant execute on function app.cv_upload_digest(uuid), app.prepare_cv_upload(uuid, uuid, uuid, text),
    app.finalize_cv_upload(uuid, uuid, text, text, bigint, bytea, bytea),
    app.prepare_cv_upload_cleanup(uuid) to ojt_api;

revoke create on schema app from ojt_cv_upload_executor;
revoke ojt_cv_upload_executor from current_user;

commit;
