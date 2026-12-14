begin;

insert into app.profiles(user_id)
values ('20610000-0000-4000-a000-000000000001'), ('20610000-0000-4000-a000-000000000002');

insert into app.discovery_sources(id, user_id, adapter_id, module, platform, method, name, scope,
    simulated, catalog_revision, reviewed_at, interval_minutes, enabled)
values ('20610000-0000-4000-b000-000000000001', '20610000-0000-4000-a000-000000000001',
    'fixture_controls', 'jobs', 'fixture', 'api', 'Fixture board', 'Local fixture', true, repeat('a',64),
    now() - interval '1 day', 60, true);

insert into app.discovery_runs(id, user_id, source_id, source_revision, run_key)
values ('20610000-0000-4000-c000-000000000001', '20610000-0000-4000-a000-000000000001',
    '20610000-0000-4000-b000-000000000001', 1, 'cycle:1');

do $$
begin
    begin
        insert into app.discovery_runs(user_id, source_id, source_revision, run_key)
        values ('20610000-0000-4000-a000-000000000001', '20610000-0000-4000-b000-000000000001', 1, 'cycle:1');
        raise exception 'duplicate cycle was accepted';
    exception when unique_violation then null;
    end;
end;
$$;

set local role ojt_api;
select set_config('app.user_id', '20610000-0000-4000-a000-000000000002', true);

do $$
begin
    if exists (select from app.discovery_sources) or exists (select from app.discovery_runs) then
        raise exception 'foreign discovery data visible';
    end if;
    if app.request_discovery_stop('20610000-0000-4000-c000-000000000001') <> 'missing' then
        raise exception 'foreign discovery control accepted';
    end if;
end;
$$;

select set_config('app.user_id', '20610000-0000-4000-a000-000000000001', true);

do $$
declare saved app.automation_settings;
begin
    saved := app.get_automation_settings();
    if saved.browser_mode <> 'background' or saved.discovery_paused or saved.version <> 1 then
        raise exception 'incorrect default automation settings';
    end if;
    saved := app.update_automation_settings(1, 'visible', true);
    if saved.version <> 2 or not saved.discovery_paused or saved.browser_mode <> 'visible' then
        raise exception 'automation settings not persisted';
    end if;
    if (app.update_automation_settings(1, 'background', false)).user_id is not null then
        raise exception 'stale automation update accepted';
    end if;
    if app.request_discovery_stop('20610000-0000-4000-c000-000000000001') <> 'requested' then
        raise exception 'stop request was not recorded';
    end if;
    if app.request_discovery_stop('20610000-0000-4000-c000-000000000001') <> 'requested' then
        raise exception 'stop request was not idempotent';
    end if;
    begin
        update app.discovery_sources set catalog_revision = repeat('b',64);
        raise exception 'API rewrote trusted catalog data';
    exception when insufficient_privilege then null;
    end;
end;
$$;

reset role;

insert into app.jobs (id, user_id, kind, dedupe_key, payload, available_at, max_attempts, state, lease_token, lease_until)
values ('20610000-0000-4000-d000-000000000001', '20610000-0000-4000-a000-000000000001',
    'discover', 'discovery-controls-test', '{"run_id":"20610000-0000-4000-c000-000000000001","page":0}',
    now(), 5, 'running', '20610000-0000-4000-e000-000000000001', now() + interval '1 minute');

set local session authorization ojt_discovery_worker_fixture;
select set_config('app.job_id', '20610000-0000-4000-d000-000000000001', true);
select set_config('app.lease_token', '20610000-0000-4000-e000-000000000002', true);

do $$
begin
    if app.commit_discovery_run_page(1, 0, 0, 0, 'completed') then
        raise exception 'stale lease recorded results';
    end if;
end;
$$;

select set_config('app.lease_token', '20610000-0000-4000-e000-000000000001', true);

do $$
begin
    if app.commit_discovery_run_page(1, 0, 0, 0, 'completed') then
        raise exception 'cancelled run recorded results';
    end if;
    if not app.finish_stopped_discovery_run() then
        raise exception 'cancellation acknowledgement failed';
    end if;
end;
$$;

reset session authorization;

insert into app.discovery_runs(id, user_id, source_id, source_revision, run_key)
values ('20610000-0000-4000-c000-000000000002', '20610000-0000-4000-a000-000000000001',
    '20610000-0000-4000-b000-000000000001', 1, 'cycle:2');

update app.jobs set payload = '{"run_id":"20610000-0000-4000-c000-000000000002","page":0}'
where id = '20610000-0000-4000-d000-000000000001';

set local session authorization ojt_discovery_worker_fixture;
do $$
begin
    if not app.commit_discovery_run_page(2, 1, 0, 1, 'completed') then
        raise exception 'current lease could not record progress';
    end if;
    if app.commit_discovery_run_page(2, 1, 0, 1, 'completed') then
        raise exception 'replaying a page recorded its counts twice';
    end if;
end;
$$;
reset session authorization;

do $$
begin
    if not exists (select from app.discovery_runs where id = '20610000-0000-4000-c000-000000000002'
        and status = 'completed' and committed_pages = 1 and accepted_count = 2
        and duplicate_count = 1 and rejected_count = 1) then
        raise exception 'committed discovery counts changed';
    end if;
end;
$$;
rollback;
