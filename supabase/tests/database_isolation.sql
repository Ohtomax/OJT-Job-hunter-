-- Run on the disposable fixture after applying database isolation.
begin;

insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
select '10000000-0000-4000-8000-000000000001'::uuid, kind, 'isolation',
    '{"rule_id":"20000000-0000-4000-8000-000000000001","rule_version":1,"adapter_id":"linkedin"}',
    now(), 2
from unnest(array['parse_cv','discover','tailor','dispatch','reconcile','poll_thread','extract_reply']) as t(kind);

insert into app.discovery_cursors (user_id, rule_id, rule_version, adapter_id, query_digest)
select user_id, id, 1, adapter, decode(repeat('ab', 32), 'hex')
from app.rules cross join unnest(array['linkedin','jobstreet']) as t(adapter);

do $$
begin
    if (
        select count(*) from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity
    ) <> 15 or exists (
        select from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relkind = 'r' and not (c.relrowsecurity and c.relforcerowsecurity)
    ) then
        raise exception 'Application tables do not all force RLS';
    end if;
    if has_schema_privilege('anon', 'app', 'USAGE') or has_schema_privilege('authenticated', 'app', 'USAGE')
        or has_column_privilege('ojt_api', 'app.gmail_connections', 'token_ciphertext', 'SELECT')
        or has_column_privilege('ojt_api', 'app.gmail_connections', 'google_subject', 'SELECT')
        or has_table_privilege('ojt_api', 'app.jobs', 'SELECT')
        or has_function_privilege('ojt_api', 'app.claim_job(text,integer)', 'EXECUTE')
        or has_column_privilege('ojt_api', 'app.applications', 'workflow', 'UPDATE')
        or has_table_privilege('ojt_oauth', 'app.oauth_attempts', 'SELECT')
        or has_table_privilege('ojt_scheduler', 'app.jobs', 'SELECT')
        or has_table_privilege('ojt_reply', 'app.gmail_connections', 'SELECT') then
        raise exception 'A restricted capability is over-privileged';
    end if;
end;
$$;

set session authorization ojt_api;
do $$
begin
    if exists (select user_id from app.profiles) then
        raise exception 'An unset HTTP subject could read profiles';
    end if;
    perform set_config('app.user_id', '10000000-0000-4000-8000-000000000001', true);
    if (select array_agg(user_id) from app.profiles)
        is distinct from array['10000000-0000-4000-8000-000000000001'::uuid] then
        raise exception 'Candidate A saw a foreign profile';
    end if;
    perform set_config('app.user_id', '10000000-0000-4000-8000-000000000002', true);
    if (select array_agg(user_id) from app.applications)
        is distinct from array['10000000-0000-4000-8000-000000000002'::uuid] then
        raise exception 'Candidate B saw a foreign application';
    end if;
    perform set_config('app.user_id', '', true);
    if exists (select user_id from app.profiles) then
        raise exception 'A cleared subject could read profiles';
    end if;
end;
$$;
reset session authorization;

do $$
declare
    principal text;
    job_kind text;
    lease record;
begin
    for principal, job_kind in
        select * from (values
            ('ojt_cv','parse_cv'), ('ojt_discovery','discover'), ('ojt_tailoring','tailor'),
            ('ojt_dispatch','dispatch'), ('ojt_reconcile','reconcile'),
            ('ojt_mail_poll','poll_thread'), ('ojt_reply','extract_reply')
        ) as workers(role, kind)
    loop
        execute format('set session authorization %I', principal);
        if app.worker_subject(array[job_kind]) is not null then
            raise exception 'A worker without lease context could access candidate data';
        end if;
        if exists (select from app.claim_job(
            case job_kind when 'dispatch' then 'discover' else 'dispatch' end, 60
        )) then
            raise exception '% could claim a job of the wrong kind', principal;
        end if;
        select * into strict lease from app.claim_job(job_kind, 60);
        perform set_config('app.job_id', lease.job_id::text, true);
        perform set_config('app.lease_token', lease.lease_token::text, true);
        if app.worker_subject(array[job_kind]) is distinct from lease.user_id then
            raise exception 'Worker scope did not follow the active lease';
        end if;
        if principal = 'ojt_discovery' then
            if (select array_agg(adapter_id) from app.discovery_cursors)
                is distinct from array['linkedin'::text] then
                raise exception 'Discovery cursor scope escaped the leased adapter or owner';
            end if;
        end if;
        if not app.finish_job(lease.job_id, lease.lease_token, null, null) then
            raise exception 'A valid lease could not be completed';
        end if;
        perform set_config('app.job_id', '', true);
        perform set_config('app.lease_token', '', true);
        execute 'reset session authorization';
    end loop;
end;
$$;

rollback;
