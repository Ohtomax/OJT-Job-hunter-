-- Run after database isolation and storage_fixture.sql on disposable PostgreSQL.
begin;

insert into auth.users (id) values
    ('40000000-0000-4000-8000-000000000001'), ('40000000-0000-4000-8000-000000000002');
insert into storage.objects (bucket_id, name) values
    ('candidate-files', '10000000-0000-4000-8000-000000000001/cv/active.pdf'),
    ('candidate-files', '10000000-0000-4000-8000-000000000001/cv/expired.pdf'),
    ('candidate-files', '10000000-0000-4000-8000-000000000001/cv/worker.pdf'),
    ('candidate-files', '10000000-0000-4000-8000-000000000002/cv/foreign.pdf');

insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, created_at, expires_at)
select '10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000001',
    'candidate-files', '10000000-0000-4000-8000-000000000001/cv/' || filename, verb, issued, ending
from (values
    ('active.pdf','read',now(),now() + interval '2 minutes'),
    ('active.pdf','delete',now(),now() + interval '2 minutes'),
    ('new.pdf','create',now(),now() + interval '2 minutes'),
    ('expired.pdf','read',now() - interval '2 minutes',now() - interval '1 minute')
) as grants(filename, verb, issued, ending);

insert into app.jobs (id, user_id, kind, dedupe_key, payload, state, available_at, attempts, max_attempts,
    lease_token, lease_until)
values ('50000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
    'parse_cv', 'storage-test', '{}', 'running', now(), 1, 2,
    '50000000-0000-4000-8000-000000000002', now() + interval '2 minutes');
insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, job_id, lease_token, expires_at)
values ('10000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002',
    'candidate-files', '10000000-0000-4000-8000-000000000001/cv/worker.pdf', 'read',
    '50000000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000002', now() + interval '1 minute');

do $$
begin
    if not exists (select from storage.buckets where id = 'candidate-files' and not public) then
        raise exception 'Candidate bucket is missing or public';
    end if;
    if has_schema_privilege('authenticated', 'app', 'USAGE') then
        raise exception 'Storage policy exposes the application schema to browsers';
    end if;
end;
$$;

set session authorization authenticated;
do $$
declare
    key_prefix constant text := '10000000-0000-4000-8000-000000000001/cv/';
begin
    perform set_config('request.jwt.claims', '{"sub":"40000000-0000-4000-8000-000000000001","app_metadata":{"ojt_storage_role":"api"}}', true);
    perform set_config('storage.operation', 'storage.object.get_authenticated', true);
    if (select array_agg(name) from storage.objects) is distinct from array[key_prefix || 'active.pdf'] then
        raise exception 'Exact read grant failed or exposed an expired or foreign object';
    end if;
    perform set_config('storage.operation', 'storage.object.sign', true);
    if (select count(*) from storage.objects) <> 1 then
        raise exception 'The grant did not permit signing the exact object';
    end if;
    perform set_config('storage.operation', 'storage.object.list', true);
    if exists (select from storage.objects) then
        raise exception 'A read grant permitted bucket listing';
    end if;
    perform set_config('storage.operation', 'storage.object.upload', true);
    insert into storage.objects (bucket_id, name) values ('candidate-files', key_prefix || 'new.pdf');
    begin
        insert into storage.objects (bucket_id, name) values ('candidate-files', key_prefix || 'wrong.pdf');
        raise exception 'A create grant permitted a different key';
    exception when insufficient_privilege then
        null;
    end;
    perform set_config('request.jwt.claims', '{"sub":"10000000-0000-4000-8000-000000000001"}', true);
    begin
        insert into storage.objects (bucket_id, name) values ('candidate-files', key_prefix || 'browser.pdf');
        raise exception 'Candidate browser was able to upload directly';
    exception when insufficient_privilege then
        null;
    end;
    perform set_config('request.jwt.claims', '{"sub":"40000000-0000-4000-8000-000000000001","app_metadata":{"ojt_storage_role":"api"}}', true);
    perform set_config('storage.operation', 'storage.object.delete', true);
    delete from storage.objects where name = key_prefix || 'active.pdf';
    if not found then
        raise exception 'Exact read and delete grants did not permit removal';
    end if;
    perform set_config('request.jwt.claims', '{"sub":"40000000-0000-4000-8000-000000000002","app_metadata":{"ojt_storage_role":"worker"}}', true);
    perform set_config('storage.operation', 'storage.object.get_authenticated', true);
    if (select array_agg(name) from storage.objects) is distinct from array[key_prefix || 'worker.pdf'] then
        raise exception 'Worker read failed within its live job lease';
    end if;
end;
$$;
reset session authorization;

update app.jobs set lease_token = '50000000-0000-4000-8000-000000000003'
where id = '50000000-0000-4000-8000-000000000001';

set session authorization authenticated;
do $$
begin
    if exists (select from storage.objects) then
        raise exception 'Storage grant outlived its issuing lease';
    end if;
end;
$$;
reset session authorization;

rollback;
