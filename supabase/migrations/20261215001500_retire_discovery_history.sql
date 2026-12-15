begin;

grant ojt_alert_executor to current_user with admin option;
grant create on schema app to ojt_alert_executor;
grant delete on app.discovery_runs to ojt_alert_executor;

create index discovery_runs_retention_idx on app.discovery_runs(user_id,finished_at,id)
    where finished_at is not null;

-- Keep intake's existing read and insert scopes when introducing the delete grant.
drop policy alert_run_executor on app.discovery_runs;
create policy alert_run_read on app.discovery_runs for select to ojt_alert_executor
    using (user_id=app.current_workspace() and run_key like 'alert:%');
create policy alert_run_insert on app.discovery_runs for insert to ojt_alert_executor
    with check (user_id=app.current_workspace() and run_key like 'alert:%');
create policy expired_discovery_history_read on app.discovery_runs for select to ojt_alert_executor
    using (user_id=app.current_workspace() and finished_at<statement_timestamp()-interval '30 days');
create policy expired_discovery_history_delete on app.discovery_runs for delete to ojt_alert_executor
    using (user_id=app.current_workspace() and finished_at<statement_timestamp()-interval '30 days');

create function app.purge_expired_discovery_runs()
returns integer
language sql security definer set search_path = pg_catalog
as $$
    with expired as (
        select r.id from app.discovery_runs r
        where r.user_id=app.current_workspace() and r.finished_at<statement_timestamp()-interval '30 days'
        order by r.finished_at,r.id limit 500
    ), removed as (
        delete from app.discovery_runs r using expired e where r.id=e.id returning r.id
    )
    select count(*)::integer from removed
$$;

alter function app.purge_expired_discovery_runs() owner to ojt_alert_executor;
revoke execute on function app.purge_expired_discovery_runs() from public;
grant execute on function app.purge_expired_discovery_runs() to ojt_alert_intake;
revoke create on schema app from ojt_alert_executor;
revoke ojt_alert_executor from current_user;

commit;
