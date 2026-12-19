begin;

alter table app.discovery_sources
    add column provider_cooldown_until timestamptz,
    add column provider_throttle_streak smallint not null default 0 check (provider_throttle_streak between 0 and 6),
    add constraint board_throttle_scope check (
        (provider_cooldown_until is null and provider_throttle_streak=0)
        or (provider_cooldown_until is not null and provider_throttle_streak>0
            and adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not simulated));

-- Carry forward the last recorded throttle when upgrading an existing workspace.
with last_board_run as (
    select distinct on (user_id,source_id) user_id,source_id,reason,started_at,finished_at,next_retry_at
    from app.discovery_runs order by user_id,source_id,started_at desc,id desc
)
update app.discovery_sources s
set provider_cooldown_until=greatest(r.next_retry_at,coalesce(r.finished_at,r.started_at)+interval '1 hour'),
    provider_throttle_streak=1
from last_board_run r where r.user_id=s.user_id and r.source_id=s.id and r.reason='provider_throttled'
    and s.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not s.simulated;

grant ojt_discovery_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor;
grant update (provider_cooldown_until,provider_throttle_streak) on app.discovery_sources to ojt_discovery_executor;

create function app.record_board_throttle(provider_seconds bigint) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
declare
    lease app.jobs := app.attached_job();
    source_key uuid;
    recorded_until timestamptz;
    cooldown_until timestamptz;
    checked_at timestamptz := clock_timestamp();
begin
    if lease.id is null or lease.kind<>'discover' or not app.lock_job(lease.id,lease.lease_token)
        or provider_seconds is null or provider_seconds<=0
        or lease.payload->>'adapter_id' not in ('linkedin_web_ph','jobstreet_web_ph') then return false; end if;
    select s.id,r.next_retry_at into source_key,recorded_until
    from app.discovery_runs r join app.discovery_sources s on s.user_id=r.user_id and s.id=r.source_id
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id' and r.finished_at is null
        and r.active_job_id=lease.id and r.active_attempt=lease.attempts and r.cancel_requested_at is null
        and r.diagnostics->>'http_status'='429' and s.adapter_id=lease.payload->>'adapter_id' and not s.simulated
        and s.version=r.source_revision and s.enabled and s.suspended_reason is null
        and s.reviewed_at<=checked_at and (s.expires_at is null or s.expires_at>checked_at)
    for update of r,s;
    if not found then return false; end if;
    if recorded_until is not null then return true; end if;
    update app.discovery_sources s
    set provider_cooldown_until=greatest(s.provider_cooldown_until,
        case when provider_seconds>31557600000 then '9999-12-31 00:00:00+00'::timestamptz
            else checked_at+make_interval(secs=>provider_seconds) end,
        checked_at+make_interval(secs=>least(86400,3600*(1<<s.provider_throttle_streak)))),
        provider_throttle_streak=least(6,s.provider_throttle_streak+1)
    where s.user_id=lease.user_id and s.id=source_key returning provider_cooldown_until into cooldown_until;
    update app.discovery_runs set next_retry_at=cooldown_until
    where user_id=lease.user_id and id::text=lease.payload->>'run_id';
    return found;
end;
$$;
alter function app.record_board_throttle(bigint) owner to ojt_discovery_executor;
revoke execute on function app.record_board_throttle(bigint) from public;
grant execute on function app.record_board_throttle(bigint) to ojt_discovery;

create or replace function app.retain_board_block() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if new.status in ('completed','failed') and new.diagnostics->>'http_status'='429' then
        select greatest(s.provider_cooldown_until,s.next_due_at) into new.next_retry_at
        from app.discovery_sources s where s.user_id=new.user_id and s.id=new.source_id
            and s.version=new.source_revision and s.adapter_id in ('linkedin_web_ph','jobstreet_web_ph')
            and s.provider_cooldown_until is not null and not s.simulated;
        if found then
            new.status := case when new.accepted_count+new.duplicate_count>0 then 'partial' else 'failed' end;
            new.reason := 'provider_throttled';
            return new;
        end if;
    end if;
    if new.status='completed' and (app.board_barrier(new.diagnostics->>'barrier') or new.rejected_count>0)
       and new.diagnostics is not null then
        new.status := 'partial';
        new.reason := coalesce(new.diagnostics->>'barrier','board_details_rejected');
    end if;
    if new.status in ('partial','failed') and app.board_barrier(new.reason) then
        update app.discovery_sources set suspended_reason=new.reason,next_due_at=null
        where user_id=new.user_id and id=new.source_id and version=new.source_revision
            and adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not simulated;
    elsif new.status='completed' and new.diagnostics->>'stage'='complete' then
        update app.discovery_sources set provider_cooldown_until=null,provider_throttle_streak=0
        where user_id=new.user_id and id=new.source_id and version=new.source_revision
            and provider_cooldown_until<=statement_timestamp()
            and adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not simulated;
    end if;
    return new;
end;
$$;

create or replace function app.begin_registered_discovery_read(catalog text)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    update app.discovery_runs r
    set status='running',diagnostics=null,reason=null,next_retry_at=null,active_job_id=lease.id,active_attempt=lease.attempts,
        focus_requested_until=null
    from app.discovery_sources s
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id'
        and r.finished_at is null and r.cancel_requested_at is null
        and r.committed_pages=(lease.payload->>'page')::integer
        and s.user_id=r.user_id and s.id=r.source_id and s.version=r.source_revision and s.enabled and s.suspended_reason is null
        and (s.provider_cooldown_until is null or s.provider_cooldown_until<=statement_timestamp())
        and s.catalog_revision=catalog and s.adapter_id=lease.payload->>'adapter_id'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp());
    return found;
end;
$$;

create or replace function app.schedule_registered_discovery(available_adapters text[])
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
        where s.user_id=owner and s.enabled and s.suspended_reason is null and s.adapter_id=any(available_adapters)
            and s.method in ('api','html','browser') and s.module='jobs'
            and s.reviewed_at<=checked_at and (s.expires_at is null or s.expires_at>checked_at)
            and (s.next_due_at is null or s.next_due_at<=checked_at)
            and (s.provider_cooldown_until is null or s.provider_cooldown_until<=checked_at)
            and not exists(select from app.discovery_runs a where a.user_id=s.user_id and a.source_id=s.id
                and a.source_revision=s.version and a.finished_at is null)
        order by s.next_due_at nulls first,s.id limit 20 for update skip locked
    loop
        with active_rules as (
            select r.id,r.version,concat('registered:',due.id,':',due.version,':',r.id,':',r.version,
                ':',extract(epoch from checked_at)) as key
            from app.rules r where r.user_id=owner and r.enabled
            -- A fixed index is shared across rules. Qualification evaluates every enabled rule.
            order by r.id
            limit case when due.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') then 1 end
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

revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;

commit;
