begin;

create role ojt_alert_intake nologin;
create role ojt_alert_executor nologin;
grant ojt_alert_executor,ojt_queue_executor to current_user with admin option;
grant usage on schema app to ojt_alert_intake,ojt_alert_executor;
grant create on schema app to ojt_alert_executor,ojt_queue_executor;

alter table app.jobs drop constraint jobs_kind_check;
alter table app.jobs add constraint jobs_kind_check check (kind in (
    'parse_cv','discover','evaluate','tailor','render_letter','dispatch','reconcile','poll_thread',
    'extract_reply','check_document','ingest_alert'
));

create or replace function app.worker_handles(job_kind text)
returns boolean
language sql stable set search_path = pg_catalog
as $$
    select case job_kind
        when 'ingest_alert' then pg_has_role(session_user,'ojt_alert_intake','member')
        when 'check_document' then pg_has_role(session_user,'ojt_document_check','member')
        when 'parse_cv' then pg_has_role(session_user,'ojt_cv','member')
        when 'discover' then pg_has_role(session_user,'ojt_discovery','member')
        when 'evaluate' then pg_has_role(session_user,'ojt_discovery','member')
        when 'tailor' then pg_has_role(session_user,'ojt_tailoring','member')
        when 'render_letter' then pg_has_role(session_user,'ojt_tailoring','member')
        when 'dispatch' then pg_has_role(session_user,'ojt_dispatch','member')
        when 'reconcile' then pg_has_role(session_user,'ojt_reconcile','member')
        when 'poll_thread' then pg_has_role(session_user,'ojt_mail_poll','member')
        when 'extract_reply' then pg_has_role(session_user,'ojt_reply','member')
        else false
    end;
$$;

grant execute on function app.claim_job(text,integer),app.finish_job(uuid,uuid,text,timestamptz) to ojt_alert_intake;
grant execute on function app.current_workspace(),app.attached_job(),app.lock_job(uuid,uuid),
    app.worker_subject(text[]),app.finish_job(uuid,uuid,text,timestamptz) to ojt_alert_executor;
grant select on app.discovery_sources,app.discovery_runs,app.automation_settings to ojt_alert_executor;
grant update (next_due_at) on app.discovery_sources to ojt_alert_executor;
grant insert on app.discovery_runs,app.jobs to ojt_alert_executor;

create policy alert_source_executor on app.discovery_sources to ojt_alert_executor
    using (user_id=app.current_workspace() and method='alert')
    with check (user_id=app.current_workspace() and method='alert');
create policy alert_settings_executor on app.automation_settings for select to ojt_alert_executor
    using (user_id=app.current_workspace());
create policy alert_run_executor on app.discovery_runs to ojt_alert_executor
    using (user_id=app.current_workspace() and run_key like 'alert:%')
    with check (user_id=app.current_workspace() and run_key like 'alert:%');
create policy alert_job_insert on app.jobs for insert to ojt_alert_executor
    with check (user_id=app.current_workspace() and kind='ingest_alert');

create function app.active_alert_sources()
returns table(id uuid,version bigint,adapter_id text,module text)
language sql stable security definer set search_path = pg_catalog
as $$
    select s.id,s.version,s.adapter_id,s.module from app.discovery_sources s
    where s.user_id=app.current_workspace() and s.enabled and s.method='alert'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp())
        and not exists (select from app.automation_settings a where a.user_id=s.user_id and a.discovery_paused)
    order by s.id
$$;

create function app.queue_alert_receipts(source_key uuid, expected_revision bigint, keys text[])
returns text[]
language plpgsql security definer set search_path = pg_catalog
as $$
declare source app.discovery_sources;
declare acknowledged text[];
begin
    if cardinality(keys)>100 or exists(select from unnest(keys) k where k is null or k !~ '^(invalid:)?[a-f0-9]{64}$')
        then raise invalid_parameter_value using message='Invalid notification receipt IDs'; end if;
    select s.* into source from app.discovery_sources s
    join app.active_alert_sources() a on a.id=s.id and a.version=s.version
    where s.id=source_key and s.version=expected_revision for share of s;
    if not found then return array[]::text[]; end if;

    select coalesce(array_agg(k),array[]::text[]) into acknowledged
    from unnest(keys) k where exists (
        select from app.discovery_runs r where r.user_id=source.user_id and r.source_id=source.id
            and r.run_key='alert:'||k and r.finished_at is not null
    );

    insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    select source.user_id,'ingest_alert',concat(source.id,':',source.version,':',k),
        jsonb_build_object('source_id',source.id,'source_revision',source.version,'adapter_id',source.adapter_id,
            'module',source.module,'receipt',k),
        statement_timestamp(),5
    from unnest(keys) k where not k=any(acknowledged)
    on conflict (user_id,kind,dedupe_key) do nothing;
    return acknowledged;
end;
$$;

create function app.commit_alert_receipt(delivery_at timestamptz, skipped integer, rejected integer, outcome text)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare lease app.jobs := app.attached_job();
declare source app.discovery_sources;
declare identity text := lease.payload->>'receipt';
begin
    if lease.id is null or lease.kind<>'ingest_alert' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    if identity !~ '^(invalid:)?[a-f0-9]{64}$' or skipped not between 0 and 100 or rejected not between 0 and 100
        or skipped+rejected>100 or num_nulls(identity,skipped,rejected)>0 then
        raise invalid_parameter_value using message='Invalid alert receipt';
    end if;
    select s.* into source from app.discovery_sources s
    where s.user_id=lease.user_id and s.id::text=lease.payload->>'source_id' and s.enabled
        and s.version::text=lease.payload->>'source_revision' and s.module=lease.payload->>'module'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()) for share;
    if not found then return false; end if;
    insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,finished_at,delivered_at,
        incomplete_count,rejected_count,reason)
    values(source.user_id,source.id,source.version,'alert:'||identity,
        case when skipped>0 or rejected>0 then 'partial' else 'completed' end,
        statement_timestamp(),delivery_at,skipped,rejected,outcome)
    on conflict (user_id,source_id,run_key) do nothing;
    return app.finish_job(lease.id,lease.lease_token,null,null);
end;
$$;

alter function app.active_alert_sources() owner to ojt_alert_executor;
alter function app.queue_alert_receipts(uuid,bigint,text[]) owner to ojt_alert_executor;
alter function app.commit_alert_receipt(timestamptz,integer,integer,text) owner to ojt_alert_executor;
revoke execute on function app.active_alert_sources(),app.queue_alert_receipts(uuid,bigint,text[]),
    app.commit_alert_receipt(timestamptz,integer,integer,text) from public;
grant execute on function app.active_alert_sources(),app.queue_alert_receipts(uuid,bigint,text[]),
    app.commit_alert_receipt(timestamptz,integer,integer,text) to ojt_alert_intake;
revoke create on schema app from ojt_alert_executor,ojt_queue_executor;
revoke ojt_alert_executor,ojt_queue_executor from current_user;
commit;
