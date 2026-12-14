begin;

create index discovery_job_run_idx on app.jobs (user_id, (payload->>'run_id'))
    where kind='discover' and state in ('pending','running') and payload ? 'run_id';

grant ojt_discovery_executor, ojt_discovery_control_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor, ojt_discovery_control_executor;
grant execute on function app.current_workspace() to ojt_discovery_executor;
grant select on app.discovery_sources, app.discovery_runs, app.automation_settings to ojt_discovery_executor;
grant insert on app.discovery_sources, app.discovery_runs to ojt_discovery_executor;
grant update (catalog_revision, platform, name, scope, module, method, simulated, reviewed_at, expires_at,
    enabled, interval_minutes, next_due_at) on app.discovery_sources to ojt_discovery_executor;
grant update (status, reason, finished_at, next_retry_at, active_job_id, active_attempt, focus_requested_until)
    on app.discovery_runs to ojt_discovery_executor;
grant execute on function app.commit_discovery_run_page(integer,integer,integer,integer,text)
    to ojt_discovery_executor;

create policy registered_discovery_settings on app.automation_settings for select to ojt_discovery_executor
    using (user_id = app.current_workspace());
create policy registered_discovery_sources on app.discovery_sources to ojt_discovery_executor
    using (user_id = app.current_workspace()) with check (user_id = app.current_workspace());
create policy registered_discovery_runs on app.discovery_runs to ojt_discovery_executor
    using (user_id = app.current_workspace()) with check (user_id = app.current_workspace());

create function app.sync_discovery_catalog(entries jsonb)
returns void
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    owner uuid := app.current_workspace();
begin
    if owner is null then return; end if;
    if jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries) > 500 then
        raise invalid_parameter_value using message = 'Invalid discovery catalog';
    end if;
    insert into app.discovery_sources as s
        (user_id,adapter_id,module,platform,method,name,scope,simulated,catalog_revision,reviewed_at,expires_at,interval_minutes)
    select owner,e.id,e.module,e.platform,e.method,e.name,e.scope,e.simulated,e.catalog_revision,e.reviewed_at,e.expires_at,
        case when e.method not in ('alert','fixture') then 60 end
    from jsonb_to_recordset(entries) as e(id text,module text,platform text,method text,name text,scope text,
        simulated boolean,catalog_revision text,reviewed_at timestamptz,expires_at timestamptz)
    on conflict (user_id,adapter_id) do update
    set catalog_revision=excluded.catalog_revision,platform=excluded.platform,name=excluded.name,scope=excluded.scope,
        module=excluded.module,method=excluded.method,simulated=excluded.simulated,reviewed_at=excluded.reviewed_at,
        expires_at=excluded.expires_at,enabled=false,next_due_at=null,
        interval_minutes=case when s.method=excluded.method then s.interval_minutes else excluded.interval_minutes end
    where s.catalog_revision <> excluded.catalog_revision;

    update app.discovery_sources s set enabled=false,next_due_at=null
    where s.user_id=owner and s.enabled
        and not exists (select from jsonb_array_elements(entries) e where e->>'id'=s.adapter_id);
end;
$$;

create function app.schedule_registered_discovery(available_adapters text[])
returns integer
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    owner uuid := app.current_workspace();
    due app.discovery_sources;
    queued integer;
    total integer := 0;
    checked_at timestamptz := statement_timestamp();
begin
    if owner is null or cardinality(available_adapters) not between 1 and 500
        or exists (select from app.automation_settings where user_id=owner and discovery_paused) then return 0; end if;
    if not exists (select from app.rules where user_id=owner and enabled) then return 0; end if;

    update app.discovery_runs r set status=case when r.cancel_requested_at is null then 'failed' else 'cancelled' end,
        reason=case when r.cancel_requested_at is null then 'discovery_job_ended' end,
        finished_at=checked_at,active_job_id=null,active_attempt=null,focus_requested_until=null
    where r.user_id=owner and r.finished_at is null and not exists (
        select from app.jobs j where j.user_id=r.user_id and j.kind='discover'
            and j.payload ? 'run_id' and j.payload->>'run_id'=r.id::text and j.state in ('pending','running')
    ) and exists (select from app.discovery_sources s where s.id=r.source_id and s.user_id=r.user_id
        and s.method in ('api','html','browser'));

    for due in
        select s.* from app.discovery_sources s
        where s.user_id=owner and s.enabled and s.adapter_id=any(available_adapters)
            and s.method in ('api','html','browser') and s.module='jobs'
            and s.reviewed_at<=checked_at and (s.expires_at is null or s.expires_at>checked_at)
            and (s.next_due_at is null or s.next_due_at<=checked_at)
            and not exists(select from app.discovery_runs a where a.user_id=s.user_id and a.source_id=s.id
                and a.source_revision=s.version and a.finished_at is null)
        order by s.next_due_at nulls first,s.id limit 20 for update skip locked
    loop
        with active_rules as (
            select r.id,r.version,concat('registered:',due.id,':',due.version,':',r.id,':',r.version,
                ':',extract(epoch from checked_at)) as key
            from app.rules r where r.user_id=owner and r.enabled
        ), runs as (
            insert into app.discovery_runs(user_id,source_id,source_revision,run_key)
            select owner,due.id,due.version,r.key from active_rules r
            on conflict (user_id,source_id,run_key) do nothing returning id,run_key
        ), jobs as (
            insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
            select owner,'discover',a.key||':0',jsonb_build_object('rule_id',a.id,'rule_version',a.version,
                'adapter_id',due.adapter_id,'run_id',r.id,'cycle',extract(epoch from checked_at)::bigint,'page',0),
                checked_at,5
            from active_rules a join runs r on r.run_key=a.key
            on conflict (user_id,kind,dedupe_key) do nothing returning id
        ) select count(*) into queued from jobs;
        total := total + queued;
        update app.discovery_sources set next_due_at=checked_at+make_interval(mins=>due.interval_minutes)
        where id=due.id and user_id=owner;
    end loop;
    return total;
end;
$$;

create function app.begin_registered_discovery_read(catalog text)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    update app.discovery_runs r
    set status='running',reason=null,next_retry_at=null,active_job_id=lease.id,active_attempt=lease.attempts,
        focus_requested_until=null
    from app.discovery_sources s
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id'
        and r.finished_at is null and r.cancel_requested_at is null
        and r.committed_pages=(lease.payload->>'page')::integer
        and s.user_id=r.user_id and s.id=r.source_id and s.version=r.source_revision and s.enabled
        and s.catalog_revision=catalog and s.adapter_id=lease.payload->>'adapter_id'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp());
    return found;
end;
$$;

create function app.set_registered_discovery_failure(failure_reason text, retry_at timestamptz)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    update app.discovery_runs
    set status=case when cancel_requested_at is not null or failure_reason='browser_closed' then 'cancelled'
            when retry_at is not null and lease.attempts<lease.max_attempts then 'deferred'
            when committed_pages>0 then 'partial' else 'failed' end,
        reason=failure_reason,
        finished_at=case when cancel_requested_at is not null or failure_reason='browser_closed'
            or retry_at is null or lease.attempts>=lease.max_attempts
            then statement_timestamp() end,
        next_retry_at=case when cancel_requested_at is null and lease.attempts<lease.max_attempts then retry_at end,
        active_job_id=null,active_attempt=null,focus_requested_until=null
    where user_id=lease.user_id and id::text=lease.payload->>'run_id' and finished_at is null;
    return found;
end;
$$;

create function app.registered_discovery_cancelled()
returns boolean
language sql stable security definer set search_path = pg_catalog
as $$
    select not exists (
        select from app.attached_job() j join app.discovery_runs r on r.user_id=j.user_id and r.id::text=j.payload->>'run_id'
        join app.discovery_sources s on s.id=r.source_id and s.user_id=r.user_id
        where j.kind='discover' and r.cancel_requested_at is null and r.finished_at is null
            and s.enabled and s.version=r.source_revision and s.reviewed_at<=statement_timestamp()
            and (s.expires_at is null or s.expires_at>statement_timestamp())
    );
$$;

create function app.apply_registered_discovery_page(search_hash bytea, expected_cursor_version bigint,
    next_cursor text, observations jsonb, inner_duplicates integer, rejected integer)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    rule_key uuid := (lease.payload->>'rule_id')::uuid;
    rule_revision bigint := (lease.payload->>'rule_version')::bigint;
    adapter_key text := lease.payload->>'adapter_id';
    duplicates integer;
    stored_version bigint;
    final_status text;
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    perform 1 from app.rules where user_id=lease.user_id and id=rule_key and version=rule_revision and enabled for share;
    if not found then return false; end if;
    perform pg_advisory_xact_lock(hashtextextended(
        concat('discovery-cursor:',lease.user_id,':',rule_key,':',rule_revision,':',adapter_key,':',encode(search_hash,'hex')),0));
    select c.version into stored_version from app.discovery_cursors c where c.user_id=lease.user_id
        and c.rule_id=rule_key and c.rule_version=rule_revision and c.adapter_id=adapter_key and c.query_digest=search_hash;
    if stored_version is distinct from expected_cursor_version then return false; end if;
    select count(*) into duplicates from jsonb_array_elements(observations) i
    where exists(select from app.listing_sources s where s.user_id=lease.user_id and s.adapter_id=adapter_key and s.is_current
        and s.external_key=i->>'external_key' and s.content_sha256=decode(i->>'content_hash','hex'));
    final_status := case when next_cursor is null then 'completed'
        when (lease.payload->>'page')::integer>=49 then 'partial' end;
    if not app.commit_discovery_run_page(jsonb_array_length(observations)-duplicates,duplicates+inner_duplicates,0,rejected,final_status)
        then return false; end if;
    if not app.apply_discovery_page(search_hash,expected_cursor_version,next_cursor,observations) then
        raise serialization_failure using message = 'Discovery page lost its lease';
    end if;
    return true;
end;
$$;

alter function app.sync_discovery_catalog(jsonb) owner to ojt_discovery_executor;
alter function app.schedule_registered_discovery(text[]) owner to ojt_discovery_executor;
alter function app.begin_registered_discovery_read(text) owner to ojt_discovery_executor;
alter function app.set_registered_discovery_failure(text,timestamptz) owner to ojt_discovery_executor;
alter function app.registered_discovery_cancelled() owner to ojt_discovery_executor;
alter function app.apply_registered_discovery_page(bytea,bigint,text,jsonb,integer,integer) owner to ojt_discovery_executor;
revoke execute on function app.sync_discovery_catalog(jsonb), app.schedule_registered_discovery(text[]),
    app.begin_registered_discovery_read(text), app.set_registered_discovery_failure(text,timestamptz), app.registered_discovery_cancelled(),
    app.apply_registered_discovery_page(bytea,bigint,text,jsonb,integer,integer) from public;
grant execute on function app.sync_discovery_catalog(jsonb), app.schedule_registered_discovery(text[]),
    app.begin_registered_discovery_read(text), app.set_registered_discovery_failure(text,timestamptz), app.registered_discovery_cancelled(),
    app.apply_registered_discovery_page(bytea,bigint,text,jsonb,integer,integer) to ojt_discovery;
revoke create on schema app from ojt_discovery_executor, ojt_discovery_control_executor;
revoke ojt_discovery_executor, ojt_discovery_control_executor from current_user;
commit;
