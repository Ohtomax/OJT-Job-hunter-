begin;

insert into app.profiles(user_id) values ('20640000-0000-4000-a000-000000000001');
insert into app.local_workspace(workspace_id) values ('20640000-0000-4000-a000-000000000001');
insert into app.automation_settings(user_id,browser_mode)
values ('20640000-0000-4000-a000-000000000001','visible');
insert into app.discovery_sources(id,user_id,adapter_id,module,platform,method,name,scope,simulated,
    catalog_revision,reviewed_at,interval_minutes,enabled)
values ('20640000-0000-4000-b000-000000000001','20640000-0000-4000-a000-000000000001',
    'browser_controls_fixture','jobs','fixture','browser','Browser fixture','Local fixture',true,
    repeat('a',64),now()-interval '1 day',60,true);
insert into app.discovery_runs(id,user_id,source_id,source_revision,run_key)
values ('20640000-0000-4000-c000-000000000001','20640000-0000-4000-a000-000000000001',
    '20640000-0000-4000-b000-000000000001',1,'browser:1');
insert into app.jobs(id,user_id,kind,dedupe_key,payload,available_at,max_attempts,state,attempts,lease_token,lease_until)
values ('20640000-0000-4000-d000-000000000001','20640000-0000-4000-a000-000000000001','discover','browser:1',
    '{"run_id":"20640000-0000-4000-c000-000000000001","adapter_id":"browser_controls_fixture","page":0}',
    now(),5,'running',1,'20640000-0000-4000-e000-000000000001',now()+interval '1 minute');

set local session authorization ojt_discovery_worker_fixture;
select set_config('app.job_id','20640000-0000-4000-d000-000000000001',true);
select set_config('app.lease_token','20640000-0000-4000-e000-000000000001',true);
do $$
begin
    if not app.begin_registered_discovery_read(repeat('a',64))
        or app.prepare_registered_browser() is distinct from 'visible' then
        raise exception 'Could not start a visible fixture';
    end if;
end;
$$;
reset session authorization;

set local role ojt_api;
select set_config('app.user_id','20640000-0000-4000-a000-000000000001',true);
do $$
begin
    perform app.update_automation_settings(1,'background',null);
    if app.request_discovery_focus('20640000-0000-4000-c000-000000000001') <> 'requested' then
        raise exception 'Changing preferences hid the existing window';
    end if;
end;
$$;
reset role;

set local session authorization ojt_discovery_worker_fixture;
do $$
begin
    if app.prepare_registered_browser() is distinct from 'visible' then
        raise exception 'A running browser changed its mode';
    end if;
    if not app.consume_registered_browser_focus() or app.consume_registered_browser_focus() then
        raise exception 'A focus request must be consumed once';
    end if;
end;
$$;
reset session authorization;

update app.jobs set attempts=2 where id='20640000-0000-4000-d000-000000000001';
set local role ojt_api;
do $$
begin
    if app.request_discovery_focus('20640000-0000-4000-c000-000000000001') <> 'conflict' then
        raise exception 'A stale browser attempt accepted a focus request';
    end if;
end;
$$;
reset role;

rollback;
