begin;

create table app.automation_settings (
    user_id uuid primary key references app.profiles (user_id) on delete cascade,
    version bigint not null default 1 check (version > 0),
    discovery_paused boolean not null default false,
    browser_mode text not null default 'background' check (browser_mode in ('background', 'visible')),
    created_at timestamptz not null default statement_timestamp(),
    updated_at timestamptz not null default statement_timestamp()
);

create table app.discovery_sources (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete cascade,
    adapter_id text not null check (adapter_id ~ '^[a-z0-9_-]{1,50}$'),
    module text not null check (module in ('jobs', 'freelancer', 'facebook')),
    platform text not null check (platform ~ '^[a-z0-9_-]{1,50}$'),
    method text not null check (method in ('api', 'html', 'browser', 'alert', 'licensed', 'fixture')),
    name text not null check (length(name) between 1 and 240),
    scope text not null check (length(scope) between 1 and 240),
    simulated boolean not null,
    catalog_revision text not null check (catalog_revision ~ '^[0-9a-f]{64}$'),
    reviewed_at timestamptz not null,
    expires_at timestamptz check (expires_at > reviewed_at),
    enabled boolean not null default false,
    interval_minutes integer,
    next_due_at timestamptz,
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default statement_timestamp(),
    updated_at timestamptz not null default statement_timestamp(),
    unique (user_id, id),
    unique (user_id, module, id),
    unique (user_id, adapter_id),
    check ((method in ('alert', 'fixture') and interval_minutes is null)
        or (method not in ('alert', 'fixture') and interval_minutes is not null and interval_minutes between 60 and 1440)),
    check (module = 'jobs' or method in ('alert', 'fixture')),
    check (method <> 'fixture' or simulated)
);

create table app.discovery_runs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null,
    source_id uuid not null,
    source_revision bigint not null check (source_revision > 0),
    run_key text not null check (length(run_key) between 1 and 240),
    status text not null default 'running'
        check (status in ('running', 'deferred', 'completed', 'partial', 'failed', 'cancelled')),
    started_at timestamptz not null default statement_timestamp(),
    created_at timestamptz not null default statement_timestamp(),
    finished_at timestamptz,
    delivered_at timestamptz,
    next_retry_at timestamptz,
    reason text check (reason ~ '^[a-z0-9_]{1,80}$'),
    actual_browser_mode text check (actual_browser_mode in ('background', 'visible')),
    cancel_requested_at timestamptz,
    focus_requested_until timestamptz,
    active_job_id uuid,
    active_attempt integer check (active_attempt > 0),
    committed_pages integer not null default 0 check (committed_pages between 0 and 50),
    accepted_count integer not null default 0 check (accepted_count >= 0),
    duplicate_count integer not null default 0 check (duplicate_count >= 0),
    incomplete_count integer not null default 0 check (incomplete_count >= 0),
    rejected_count integer not null default 0 check (rejected_count >= 0),
    unique (user_id, id),
    unique (user_id, source_id, run_key),
    foreign key (user_id, source_id) references app.discovery_sources (user_id, id) on delete restrict,
    check ((status in ('completed', 'partial', 'failed', 'cancelled')) = (finished_at is not null)),
    check ((active_job_id is null) = (active_attempt is null)),
    check (focus_requested_until is null or (actual_browser_mode = 'visible' and active_job_id is not null))
);

create index discovery_sources_due_idx on app.discovery_sources (next_due_at, user_id, id) where enabled;
create index discovery_runs_source_time_idx on app.discovery_runs (user_id, source_id, started_at desc, id desc);
create index discovery_runs_recent_idx on app.discovery_runs (user_id, started_at desc, id desc);
create index discovery_runs_unfinished_idx on app.discovery_runs (user_id, started_at)
    where finished_at is null;

create trigger automation_settings_version before update on app.automation_settings
    for each row execute function app.advance_row_version();
create trigger discovery_sources_version before update of catalog_revision, enabled, interval_minutes on app.discovery_sources
    for each row when (old is distinct from new) execute function app.advance_row_version();

alter table app.automation_settings enable row level security;
alter table app.automation_settings force row level security;
alter table app.discovery_sources enable row level security;
alter table app.discovery_sources force row level security;
alter table app.discovery_runs enable row level security;
alter table app.discovery_runs force row level security;

create role ojt_discovery_control_executor nologin;
grant ojt_discovery_control_executor to current_user with admin option;
grant usage, create on schema app to ojt_discovery_control_executor;
grant execute on function app.candidate_subject(), app.current_workspace(), app.attached_job(), app.lock_job(uuid, uuid),
    app.worker_subject(text[]) to ojt_discovery_control_executor;
grant select, insert on app.automation_settings to ojt_discovery_control_executor;
grant update (discovery_paused, browser_mode) on app.automation_settings to ojt_discovery_control_executor;
grant select on app.discovery_sources, app.discovery_runs to ojt_api, ojt_discovery_control_executor;
grant update (enabled, interval_minutes) on app.discovery_sources to ojt_discovery_control_executor;
grant update (accepted_count, duplicate_count, incomplete_count, rejected_count, committed_pages,
    status, finished_at, cancel_requested_at, focus_requested_until, active_job_id, active_attempt)
    on app.discovery_runs to ojt_discovery_control_executor;
grant select (id, state, lease_until, attempts) on app.jobs to ojt_discovery_control_executor;

create policy automation_settings_control on app.automation_settings to ojt_discovery_control_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));
create policy automation_settings_worker_read on app.automation_settings for select to ojt_discovery_control_executor
    using (pg_has_role(session_user, 'ojt_discovery', 'member') and user_id = (select app.current_workspace()));
create policy discovery_source_api on app.discovery_sources for select to ojt_api
    using (user_id = (select app.candidate_subject()));
create policy discovery_run_api on app.discovery_runs for select to ojt_api
    using (user_id = (select app.candidate_subject()));
create policy discovery_source_control on app.discovery_sources to ojt_discovery_control_executor
    using (user_id = (select app.candidate_subject()) or user_id = (select app.worker_subject(array['discover'])))
    with check (user_id = (select app.candidate_subject()));
create policy discovery_run_control on app.discovery_runs to ojt_discovery_control_executor
    using (user_id = (select app.candidate_subject()) or (
        user_id = (select app.worker_subject(array['discover']))
        and id::text = (select (app.attached_job()).payload->>'run_id')))
    with check (user_id = (select app.candidate_subject()) or (
        user_id = (select app.worker_subject(array['discover']))
        and id::text = (select (app.attached_job()).payload->>'run_id')));
create policy discovery_active_job_control on app.jobs for select to ojt_discovery_control_executor
    using (kind = 'discover' and user_id = (select app.candidate_subject()));

create function app.get_automation_settings()
returns app.automation_settings
language plpgsql stable security definer set search_path = pg_catalog
as $$
declare
    saved app.automation_settings;
begin
    saved.user_id := app.candidate_subject();
    if saved.user_id is null then return null; end if;
    select * into saved from app.automation_settings where user_id = app.candidate_subject();
    if not found then
        saved.user_id := app.candidate_subject();
        saved.version := 1;
        saved.browser_mode := 'background';
        saved.discovery_paused := false;
    end if;
    return saved;
end;
$$;

create function app.discovery_reads_paused()
returns boolean
language sql stable security definer set search_path = pg_catalog
as $$
    select coalesce((select discovery_paused from app.automation_settings where user_id = app.current_workspace()), false);
$$;

create function app.update_automation_settings(expected_version bigint, requested_mode text, requested_pause boolean)
returns app.automation_settings
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    owner uuid := app.candidate_subject();
    saved app.automation_settings;
begin
    if owner is null or (requested_mode is null and requested_pause is null) then return null; end if;
    if expected_version = 1 then
        insert into app.automation_settings(user_id, version, browser_mode, discovery_paused)
        values (owner, 2, coalesce(requested_mode, 'background'), coalesce(requested_pause, false))
        on conflict (user_id) do nothing returning * into saved;
        if found then return saved; end if;
    end if;
    update app.automation_settings
    set browser_mode = coalesce(requested_mode, browser_mode),
        discovery_paused = coalesce(requested_pause, discovery_paused)
    where user_id = owner and version = expected_version
    returning * into saved;
    return saved;
end;
$$;

create function app.update_discovery_source(source_key uuid, expected_version bigint,
    requested_enabled boolean, requested_interval integer)
returns text
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    current_source app.discovery_sources;
begin
    select * into current_source from app.discovery_sources
    where id = source_key and user_id = app.candidate_subject() for update;
    if not found then return 'missing'; end if;
    if current_source.version is distinct from expected_version then return 'conflict'; end if;
    if requested_interval is not null and (current_source.interval_minutes is null
        or requested_interval not between 60 and 1440) then return 'invalid_interval'; end if;
    if requested_enabled is true and (current_source.reviewed_at > statement_timestamp()
        or current_source.expires_at <= statement_timestamp()) then return 'unavailable'; end if;
    update app.discovery_sources
    set enabled = coalesce(requested_enabled, enabled),
        interval_minutes = coalesce(requested_interval, interval_minutes)
    where id = current_source.id and user_id = current_source.user_id;
    return 'updated';
end;
$$;

create function app.request_discovery_stop(run_key uuid)
returns text
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    run app.discovery_runs;
begin
    select r.* into run from app.discovery_runs r
    where r.id = request_discovery_stop.run_key and r.user_id = app.candidate_subject() for update;
    if not found then return 'missing'; end if;
    if run.status = 'cancelled' then return 'cancelled'; end if;
    if run.finished_at is not null then return 'conflict'; end if;
    if run.cancel_requested_at is null then
        update app.discovery_runs set cancel_requested_at = statement_timestamp(), focus_requested_until = null
        where id = run.id and user_id = run.user_id;
    end if;
    return 'requested';
end;
$$;

create function app.request_discovery_focus(run_key uuid)
returns text
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    run app.discovery_runs;
begin
    select r.* into run from app.discovery_runs r
    where r.id = request_discovery_focus.run_key and r.user_id = app.candidate_subject() for update;
    if not found then return 'missing'; end if;
    if run.status <> 'running' or run.cancel_requested_at is not null
        or run.actual_browser_mode is distinct from 'visible' or not exists (
            select from app.jobs j where j.id = run.active_job_id and j.attempts = run.active_attempt
              and j.state = 'running' and j.lease_until > statement_timestamp()
        ) then return 'conflict'; end if;
    update app.discovery_runs set focus_requested_until = statement_timestamp() + interval '5 seconds'
    where id = run.id and user_id = run.user_id;
    return 'requested';
end;
$$;

create function app.commit_discovery_run_page(accepted integer, duplicates integer, incomplete integer,
    rejected integer, final_status text)
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    run app.discovery_runs;
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if least(accepted, duplicates, incomplete, rejected) < 0
        or greatest(accepted, duplicates, incomplete, rejected) > 100
        or accepted + duplicates + incomplete + rejected > 100
        or num_nulls(accepted, duplicates, incomplete, rejected) <> 0
        or final_status not in ('completed', 'partial') then
        raise invalid_parameter_value using message = 'Invalid discovery run progress';
    end if;
    select * into run from app.discovery_runs
    where id::text = lease.payload->>'run_id' and user_id = lease.user_id for update;
    if not found or run.finished_at is not null or run.cancel_requested_at is not null
        or (lease.payload->>'page')::integer is distinct from run.committed_pages then return false; end if;
    perform 1 from app.discovery_sources s
    where s.id = run.source_id and s.user_id = run.user_id and s.version = run.source_revision
        and s.enabled and s.reviewed_at <= statement_timestamp()
        and (s.expires_at is null or s.expires_at > statement_timestamp()) for share;
    if not found then return false; end if;
    update app.discovery_runs
    set accepted_count = accepted_count + accepted, duplicate_count = duplicate_count + duplicates,
        incomplete_count = incomplete_count + incomplete, rejected_count = rejected_count + rejected,
        committed_pages = committed_pages + 1, status = coalesce(final_status, 'running'),
        finished_at = case when final_status is not null then statement_timestamp() end,
        active_job_id = null, active_attempt = null, focus_requested_until = null
    where id = run.id and user_id = run.user_id;
    return true;
end;
$$;

create function app.finish_stopped_discovery_run()
returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    update app.discovery_runs
    set status = 'cancelled', finished_at = statement_timestamp(), focus_requested_until = null,
        active_job_id = null, active_attempt = null
    where id::text = lease.payload->>'run_id' and user_id = lease.user_id
        and cancel_requested_at is not null and finished_at is null;
    return found;
end;
$$;

alter function app.get_automation_settings() owner to ojt_discovery_control_executor;
alter function app.discovery_reads_paused() owner to ojt_discovery_control_executor;
alter function app.update_automation_settings(bigint, text, boolean) owner to ojt_discovery_control_executor;
alter function app.update_discovery_source(uuid, bigint, boolean, integer) owner to ojt_discovery_control_executor;
alter function app.request_discovery_stop(uuid) owner to ojt_discovery_control_executor;
alter function app.request_discovery_focus(uuid) owner to ojt_discovery_control_executor;
alter function app.commit_discovery_run_page(integer, integer, integer, integer, text) owner to ojt_discovery_control_executor;
alter function app.finish_stopped_discovery_run() owner to ojt_discovery_control_executor;
revoke execute on function app.get_automation_settings(), app.update_automation_settings(bigint, text, boolean),
    app.update_discovery_source(uuid, bigint, boolean, integer), app.request_discovery_stop(uuid),
    app.request_discovery_focus(uuid), app.commit_discovery_run_page(integer, integer, integer, integer, text),
    app.finish_stopped_discovery_run() from public;
grant execute on function app.get_automation_settings(), app.update_automation_settings(bigint, text, boolean),
    app.update_discovery_source(uuid, bigint, boolean, integer), app.request_discovery_stop(uuid),
    app.request_discovery_focus(uuid) to ojt_api;
grant execute on function app.commit_discovery_run_page(integer, integer, integer, integer, text),
    app.finish_stopped_discovery_run() to ojt_discovery;
revoke execute on function app.discovery_reads_paused() from public;
grant execute on function app.discovery_reads_paused() to ojt_discovery;
revoke create on schema app from ojt_discovery_control_executor;
revoke ojt_discovery_control_executor from current_user;

commit;
