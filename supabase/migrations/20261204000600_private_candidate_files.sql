begin;

insert into storage.buckets (id, name, public)
values ('candidate-files', 'candidate-files', false)
on conflict (id) do update set public = false;

grant ojt_storage_executor to current_user with admin option;
grant create on schema app to ojt_storage_executor;
grant usage on schema auth to ojt_storage_executor;
grant execute on function auth.uid(), auth.jwt() to ojt_storage_executor;

create function app.has_storage_grant(request_bucket text, request_key text, request_verb text)
returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
    select exists (
        select from app.storage_grants g
        where request_bucket = 'candidate-files'
            and auth.jwt()->'app_metadata'->>'ojt_storage_role' in ('api', 'worker')
            and g.service_auth_uid = auth.uid() and g.bucket_id = request_bucket
            and g.object_key = request_key and g.operation = request_verb
            and g.user_id::text = split_part(request_key, '/', 1)
            and g.expires_at > statement_timestamp()
            and (g.job_id is null or exists (
                select from app.jobs j where j.id = g.job_id and j.user_id = g.user_id
                    and j.lease_token = g.lease_token and j.state = 'running'
                    and j.lease_until > statement_timestamp()
            ))
    );
$$;
alter function app.has_storage_grant(text, text, text) owner to ojt_storage_executor;
revoke execute on function app.has_storage_grant(text, text, text) from public;
grant execute on function app.has_storage_grant(text, text, text) to authenticated;

revoke create on schema app from ojt_storage_executor;
revoke ojt_storage_executor from current_user;

create policy candidate_files_read_grant on storage.objects for select to authenticated
using (
    bucket_id = 'candidate-files'
    and storage.allow_any_operation(array[
        'object.get_authenticated', 'object.get_authenticated_info', 'object.head_authenticated_info',
        'object.sign', 'object.delete'
    ])
    and app.has_storage_grant(bucket_id, name, 'read')
);

create policy candidate_files_create_grant on storage.objects for insert to authenticated
with check (
    bucket_id = 'candidate-files'
    and storage.allow_any_operation(array['object.upload'])
    and app.has_storage_grant(bucket_id, name, 'create')
);

create policy candidate_files_delete_grant on storage.objects for delete to authenticated
using (
    bucket_id = 'candidate-files'
    and storage.allow_any_operation(array['object.delete'])
    and app.has_storage_grant(bucket_id, name, 'delete')
);

commit;
