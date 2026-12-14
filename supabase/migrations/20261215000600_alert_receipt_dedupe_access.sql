begin;

-- PostgreSQL checks SELECT on the columns named by ON CONFLICT. Keep this
-- permission limited to the private executor, the local owner and intake jobs.
grant select (user_id, kind, dedupe_key) on app.jobs to ojt_alert_executor;
create policy alert_job_dedupe on app.jobs for select to ojt_alert_executor
    using (user_id = app.current_workspace() and kind = 'ingest_alert');

commit;
