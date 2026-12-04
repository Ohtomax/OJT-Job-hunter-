begin;

grant ojt_profile_executor to current_user with admin option;
grant create on schema app to ojt_profile_executor;
grant select (user_id, id, parse_state) on app.cv_versions to ojt_profile_executor;
grant update (active_cv_version_id) on app.profiles to ojt_profile_executor;
create policy profile_executor_cv_read on app.cv_versions for select to ojt_profile_executor
    using (user_id = (select app.candidate_subject()));

create function app.activate_cv(cv_id uuid, expected_version bigint)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    owner_id uuid := app.candidate_subject();
    parse_status text;
begin
    select c.parse_state into parse_status from app.cv_versions c where c.user_id = owner_id and c.id = cv_id;
    if not found then return 'missing'; end if;
    if parse_status <> 'ready' then return 'not_ready'; end if;
    update app.profiles set active_cv_version_id = cv_id, version = version + 1
    where user_id = owner_id and version = expected_version;
    if not found then return 'conflict'; end if;
    return 'activated';
end;
$$;
alter function app.activate_cv(uuid, bigint) owner to ojt_profile_executor;
revoke execute on function app.activate_cv(uuid, bigint) from public;
grant execute on function app.activate_cv(uuid, bigint) to ojt_api;
revoke create on schema app from ojt_profile_executor;
revoke ojt_profile_executor from current_user;

create role ojt_cv_parser_executor nologin;
grant ojt_cv_parser_executor to current_user with admin option;
grant usage, create on schema app to ojt_cv_parser_executor;
grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz) to ojt_cv_parser_executor;
grant select on app.cv_versions to ojt_cv_parser_executor;
grant update (parse_state, extracted_text, structured_cv, parser_version, failure_code)
    on app.cv_versions to ojt_cv_parser_executor;
grant insert on app.storage_grants to ojt_cv_parser_executor;

create policy parse_assigned_cv on app.cv_versions to ojt_cv_parser_executor
    using (user_id = (select app.worker_subject(array['parse_cv'])))
    with check (user_id = (select app.worker_subject(array['parse_cv'])));
create policy parse_exact_read_grant on app.storage_grants for insert to ojt_cv_parser_executor
    with check (user_id = (select app.worker_subject(array['parse_cv'])) and job_id is not null and operation = 'read');

create function app.open_cv_parse(storage_subject uuid)
returns table (id uuid, object_key text, media_type text, sha256 bytea)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    cv app.cv_versions;
begin
    if lease.id is null or lease.kind <> 'parse_cv' or not app.lock_job(lease.id, lease.lease_token) then return; end if;
    select c.* into cv from app.cv_versions c where c.user_id = lease.user_id
        and c.id = (lease.payload->>'cv_version_id')::uuid for update;
    if not found or cv.parse_state in ('ready','failed') then
        perform app.finish_job(lease.id, lease.lease_token, null, null);
        return;
    end if;

    update app.cv_versions c set parse_state = 'processing' where c.id = cv.id and c.user_id = cv.user_id;
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, job_id,
        lease_token, expires_at)
    values (cv.user_id, storage_subject, 'candidate-files', cv.object_key, 'read', lease.id, lease.lease_token,
        least(lease.lease_until, now() + interval '2 minutes'));
    return query select cv.id, cv.object_key, cv.media_type, cv.sha256;
end;
$$;

create function app.complete_cv_parse(cv_id uuid, text_content text, extraction jsonb, parser text, failure text)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'parse_cv' or (lease.payload->>'cv_version_id')::uuid is distinct from cv_id
        or not app.lock_job(lease.id, lease.lease_token) then return false; end if;

    update app.cv_versions c
    set parse_state = case when failure is null then 'ready' else 'failed' end,
        extracted_text = text_content, structured_cv = extraction, parser_version = parser, failure_code = failure
    where c.user_id = lease.user_id and c.id = cv_id and c.parse_state = 'processing';
    if not found then return false; end if;
    if not app.finish_job(lease.id, lease.lease_token, failure, null) then
        raise invalid_parameter_value using message = 'CV parse lease changed';
    end if;
    return true;
end;
$$;

create function app.defer_cv_parse()
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    retry_at timestamptz;
begin
    if lease.id is null or lease.kind <> 'parse_cv' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if lease.attempts >= lease.max_attempts then
        update app.cv_versions c set parse_state='failed', failure_code='parse_unavailable'
        where c.user_id=lease.user_id and c.id=(lease.payload->>'cv_version_id')::uuid
            and c.parse_state in ('uploaded','processing');
    else
        retry_at := clock_timestamp() + make_interval(secs => power(2, least(lease.attempts, 8)) + random());
    end if;
    if not app.finish_job(lease.id, lease.lease_token, 'parse_unavailable', retry_at) then
        raise invalid_parameter_value using message = 'CV parse lease changed';
    end if;
    return true;
end;
$$;

alter function app.open_cv_parse(uuid) owner to ojt_cv_parser_executor;
alter function app.complete_cv_parse(uuid, text, jsonb, text, text) owner to ojt_cv_parser_executor;
alter function app.defer_cv_parse() owner to ojt_cv_parser_executor;
revoke execute on function app.open_cv_parse(uuid), app.complete_cv_parse(uuid, text, jsonb, text, text),
    app.defer_cv_parse() from public;
grant execute on function app.open_cv_parse(uuid), app.complete_cv_parse(uuid, text, jsonb, text, text),
    app.defer_cv_parse() to ojt_cv;
revoke create on schema app from ojt_cv_parser_executor;
revoke ojt_cv_parser_executor from current_user;

commit;
