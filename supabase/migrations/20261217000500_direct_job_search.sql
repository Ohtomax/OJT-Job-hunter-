begin;

grant ojt_discovery_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor;
set local role ojt_discovery_executor;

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
        where s.user_id=owner and s.enabled and s.adapter_id=any(available_adapters)
            and s.method in ('api','html','browser') and s.module='jobs'
            and s.reviewed_at<=checked_at and (s.expires_at is null or s.expires_at>checked_at)
            and (s.next_due_at is null or s.next_due_at<=checked_at)
            and not exists(select from app.discovery_runs a where a.user_id=s.user_id and a.source_id=s.id
                and a.source_revision=s.version and a.finished_at is null)
            and not exists (select from app.discovery_runs b where b.user_id=owner and b.source_id=s.id
                and b.source_revision=s.version and s.adapter_id in ('linkedin_web_ph','jobstreet_web_ph')
                and b.status='failed' and b.reason in ('browser_login_required','browser_challenge',
                  'browser_layout_unavailable','provider_authorization_required','source_redirect_denied','source_review_unavailable'))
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

reset role;
revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;
commit;
