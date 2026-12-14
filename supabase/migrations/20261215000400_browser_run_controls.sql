begin;

grant ojt_discovery_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor;
grant update (actual_browser_mode) on app.discovery_runs to ojt_discovery_executor;

create function app.prepare_registered_browser()
returns text
language plpgsql security definer set search_path = pg_catalog
as $$
declare lease app.jobs := app.attached_job();
declare mode text;
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return null; end if;
    update app.discovery_runs r set actual_browser_mode=coalesce(r.actual_browser_mode,(
        select a.browser_mode from app.automation_settings a where a.user_id=r.user_id
    ),'background')
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id'
        and r.status='running' and r.finished_at is null and r.cancel_requested_at is null
        and r.active_job_id=lease.id and r.active_attempt=lease.attempts
        and exists (select from app.discovery_sources s where s.user_id=r.user_id and s.id=r.source_id
            and s.enabled and s.version=r.source_revision and s.method='browser')
    returning r.actual_browser_mode into mode;
    return mode;
end;
$$;

create function app.consume_registered_browser_focus()
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    update app.discovery_runs r set focus_requested_until=null
    where r.user_id=lease.user_id and r.id::text=lease.payload->>'run_id'
        and r.active_job_id=lease.id and r.active_attempt=lease.attempts
        and r.actual_browser_mode='visible' and r.focus_requested_until>statement_timestamp()
        and r.finished_at is null and r.cancel_requested_at is null;
    return found;
end;
$$;

alter function app.prepare_registered_browser() owner to ojt_discovery_executor;
alter function app.consume_registered_browser_focus() owner to ojt_discovery_executor;
revoke execute on function app.prepare_registered_browser(),app.consume_registered_browser_focus() from public;
grant execute on function app.prepare_registered_browser(),app.consume_registered_browser_focus() to ojt_discovery;
revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;
commit;
