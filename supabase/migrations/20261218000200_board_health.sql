begin;

-- A block outlives run retention. Changing cadence or catalog metadata cannot
-- clear it. The API separately requires an authorization assertion on enable.
alter table app.discovery_sources add column suspended_reason text
    check (suspended_reason is null or (adapter_id in ('linkedin_web_ph','jobstreet_web_ph')
        and suspended_reason ~ '^[a-z0-9_]{1,80}$'));
alter table app.discovery_runs add column diagnostics jsonb;
alter table app.discovery_sources
    add column handoff_checked_at timestamptz,
    add column handoff_reason text check (handoff_reason in ('handoff_unavailable','handoff_full','handoff_disabled'));

-- This is the intake worker's last check of the private spool. It makes no
-- claim that Mail is open, the local rule ran or any message was delivered.
grant ojt_alert_executor to current_user with admin option;
grant create on schema app to ojt_alert_executor;
grant update (handoff_checked_at,handoff_reason) on app.discovery_sources to ojt_alert_executor;
create function app.record_job_handoff(source_key uuid, expected_version bigint, outcome text)
returns void language sql security definer set search_path=pg_catalog as $$
    update app.discovery_sources s
    set handoff_checked_at=statement_timestamp(),handoff_reason=outcome
    where s.id=source_key and s.version=expected_version and s.adapter_id in ('linkedin_mail_ph','jobstreet_mail_ph')
        and not s.simulated and exists(select from app.active_alert_sources() a where a.id=s.id and a.version=s.version);
$$;
alter function app.record_job_handoff(uuid,bigint,text) owner to ojt_alert_executor;
revoke execute on function app.record_job_handoff(uuid,bigint,text) from public;
grant execute on function app.record_job_handoff(uuid,bigint,text) to ojt_alert_intake;
revoke create on schema app from ojt_alert_executor;
revoke ojt_alert_executor from current_user;

create function app.board_barrier(reason text) returns boolean
language sql immutable set search_path=pg_catalog as $$
    select reason in ('browser_login_required','browser_challenge','browser_layout_unavailable',
        'provider_authorization_required','source_redirect_denied','source_review_unavailable',
        'source_destination_denied','invalid_feed','feed_page_too_large','browser_confinement_unavailable',
        'display_unavailable','browser_navigation_failed')
$$;

-- Preserve known refusals and conservatively require review if history is
-- already missing for a reader which had been scheduled.
update app.discovery_sources s
set suspended_reason=coalesce((
    select r.reason from app.discovery_runs r where r.user_id=s.user_id and r.source_id=s.id
        and r.source_revision=s.version and r.status in ('failed','partial') and app.board_barrier(r.reason)
    order by r.started_at desc,r.id desc limit 1
),case when s.enabled and s.next_due_at is not null and not exists (
    select from app.discovery_runs r where r.user_id=s.user_id and r.source_id=s.id and r.source_revision=s.version
) then 'source_review_unavailable' end)
where s.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not s.simulated;
update app.discovery_sources set next_due_at=null where suspended_reason is not null;

grant ojt_discovery_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor;
grant update (suspended_reason) on app.discovery_sources to ojt_discovery_executor;
grant update (diagnostics) on app.discovery_runs to ojt_discovery_executor;
revoke execute on function app.board_barrier(text) from public;
grant execute on function app.board_barrier(text) to ojt_discovery_executor;

create function app.clear_reviewed_board_block() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
    new.suspended_reason := null;
    new.next_due_at := null;
    new.handoff_checked_at := null;
    new.handoff_reason := null;
    return new;
end;
$$;
revoke execute on function app.clear_reviewed_board_block() from public;
create trigger discovery_board_review before update of enabled on app.discovery_sources
    for each row when (not old.enabled and new.enabled and (old.suspended_reason is not null
        or old.adapter_id in ('linkedin_mail_ph','jobstreet_mail_ph')))
    execute function app.clear_reviewed_board_block();

-- A hard barrier after valid details commits the validated subset and blocks
-- the revision in the same transaction. Cancellation never records late data.
create function app.retain_board_block() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if new.status='completed' and (app.board_barrier(new.diagnostics->>'barrier') or new.rejected_count>0)
       and new.diagnostics is not null then
        new.status := 'partial';
        new.reason := coalesce(new.diagnostics->>'barrier','board_details_rejected');
    end if;
    if new.status in ('partial','failed') and app.board_barrier(new.reason) then
        update app.discovery_sources set suspended_reason=new.reason,next_due_at=null
        where user_id=new.user_id and id=new.source_id and version=new.source_revision
            and adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not simulated;
    end if;
    return new;
end;
$$;
alter function app.retain_board_block() owner to ojt_discovery_executor;
revoke execute on function app.retain_board_block() from public;
create trigger discovery_board_block before insert or update of finished_at on app.discovery_runs
    for each row when (new.finished_at is not null and new.status in ('failed','partial','completed'))
    execute function app.retain_board_block();

set local role ojt_discovery_executor;
-- Accept only bounded counters and enums. Never store a URL, body, header or
-- browser message. A worker can report only its currently leased board run.
create function app.record_board_diagnostics(stage text, http_status integer, cards integer, details integer,
    barrier text, skipped integer)
returns boolean language plpgsql security definer set search_path=pg_catalog as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind<>'discover' or not app.lock_job(lease.id,lease.lease_token)
        or lease.payload->>'adapter_id' not in ('linkedin_web_ph','jobstreet_web_ph') then return false; end if;
    if num_nulls(stage,cards,details,skipped)>0 or stage not in ('browser','index_read','index_navigation',
        'index_cards','index_identity','detail_read','detail_body','detail_navigation','complete')
        or http_status not between 100 and 999 or cards not between 0 and 100 or details not between 0 and 8
        or skipped not between 0 and 100 or (barrier is not null and not app.board_barrier(barrier))
        then raise invalid_parameter_value using message='Invalid board counters'; end if;
    update app.discovery_runs r set diagnostics=jsonb_build_object('stage',stage,'http_status',http_status,
        'cards',cards,'details',details,'parser','ph_web_v1','barrier',barrier,'skipped',skipped)
    from app.discovery_sources s
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id'
        and r.finished_at is null and r.cancel_requested_at is null
        and r.active_job_id=lease.id and r.active_attempt=lease.attempts
        and s.user_id=r.user_id and s.id=r.source_id and s.version=r.source_revision and s.enabled
        and s.suspended_reason is null and s.adapter_id=lease.payload->>'adapter_id';
    return found;
end;
$$;
revoke execute on function app.record_board_diagnostics(text,integer,integer,integer,text,integer) from public;
grant execute on function app.record_board_diagnostics(text,integer,integer,integer,text,integer) to ojt_discovery;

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

reset role;
revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;
commit;
