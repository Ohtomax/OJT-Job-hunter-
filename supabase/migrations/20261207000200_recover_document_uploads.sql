begin;

create role ojt_document_sweep_executor nologin;
grant ojt_document_sweep_executor to current_user with admin option;
grant usage, create on schema app to ojt_document_sweep_executor;
grant select (user_id, object_key) on app.documents to ojt_document_sweep_executor;
grant select, insert, delete on app.storage_grants to ojt_document_sweep_executor;
grant update (expires_at) on app.storage_grants to ojt_document_sweep_executor;

create policy document_sweep_find_references on app.documents for select to ojt_document_sweep_executor using (true);
create policy document_sweep_grants on app.storage_grants to ojt_document_sweep_executor
    using (job_id is null and split_part(object_key, '/', 2) = 'documents')
    with check (job_id is null and split_part(object_key, '/', 2) = 'documents' and operation in ('read','delete'));

create function app.claim_document_upload_orphan(storage_subject uuid)
returns table (cleanup_id uuid, object_key text)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    reservation app.storage_grants;
begin
    select g.* into reservation from app.storage_grants g
    where g.operation = 'create' and g.expires_at <= clock_timestamp() - interval '2 minutes'
        and not exists (select from app.documents c where c.user_id = g.user_id and c.object_key = g.object_key)
        and not exists (select from app.storage_grants pending
            where pending.object_key = g.object_key and pending.operation = 'delete'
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

create function app.finish_document_upload_orphan(cleanup_id uuid)
returns void
language sql security definer
set search_path = pg_catalog
as $$
    delete from app.storage_grants g using app.storage_grants witness
    where witness.id = cleanup_id and witness.operation = 'delete'
        and witness.expires_at > statement_timestamp() and g.object_key = witness.object_key
        and not exists (select from app.documents c where c.user_id = g.user_id and c.object_key = g.object_key);
$$;

alter function app.claim_document_upload_orphan(uuid) owner to ojt_document_sweep_executor;
alter function app.finish_document_upload_orphan(uuid) owner to ojt_document_sweep_executor;
revoke execute on function app.claim_document_upload_orphan(uuid), app.finish_document_upload_orphan(uuid) from public;
grant execute on function app.claim_document_upload_orphan(uuid), app.finish_document_upload_orphan(uuid) to ojt_storage_maintenance;
revoke create on schema app from ojt_document_sweep_executor;
revoke ojt_document_sweep_executor from current_user;

-- A document worker reaps only exhausted leases for its own job kind.
grant ojt_queue_executor to current_user with admin option;
grant create on schema app to ojt_queue_executor;
create function app.expire_document_checks()
returns integer
language sql security definer
set search_path = pg_catalog
as $$
    with expired as (
        select j.id from app.jobs j where j.kind = 'check_document' and j.state = 'running'
            and j.attempts = j.max_attempts and j.lease_until <= statement_timestamp()
        order by j.lease_until, j.id limit 100 for update skip locked
    ), finished as (
        update app.jobs j set state = 'dead', lease_token = null, lease_until = null,
            last_error_code = 'lease_expired', finished_at = clock_timestamp()
        from expired where j.id = expired.id returning j.id
    ) select count(*)::integer from finished;
$$;
alter function app.expire_document_checks() owner to ojt_queue_executor;
revoke execute on function app.expire_document_checks() from public;
grant execute on function app.expire_document_checks() to ojt_document_check;
revoke create on schema app from ojt_queue_executor;
revoke ojt_queue_executor from current_user;

commit;
