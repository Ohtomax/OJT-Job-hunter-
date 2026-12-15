-- Run in a disposable migrated database with the local fixture roles.
begin;

insert into app.profiles(user_id) values('10020003-0000-4000-a000-000000000001'),('10020003-0000-4000-a000-000000000002');
insert into app.local_workspace(workspace_id) values('10020003-0000-4000-a000-000000000001');

insert into app.discovery_sources(id,user_id,adapter_id,module,platform,method,name,scope,simulated,catalog_revision,reviewed_at,interval_minutes)
values ('10020003-0000-4000-a000-000000000003','10020003-0000-4000-a000-000000000001',
        'retention_fixture','jobs','lever','api','Fixture','Test',true,repeat('1',64),now(),60),
       ('10020003-0000-4000-a000-000000000004','10020003-0000-4000-a000-000000000002',
        'retention_fixture','jobs','lever','api','Fixture','Test',true,repeat('1',64),now(),60);

insert into app.discovery_runs(user_id,source_id,run_key,source_revision,status,started_at,finished_at)
select '10020003-0000-4000-a000-000000000001','10020003-0000-4000-a000-000000000003',
       'old:'||n,1,'completed',now()-interval '32 days',now()-interval '31 days'
from generate_series(1,501) n;

insert into app.discovery_runs(user_id,source_id,run_key,source_revision,status,started_at,finished_at)
values ('10020003-0000-4000-a000-000000000001','10020003-0000-4000-a000-000000000003','recent',1,'completed',
        now()-interval '30 days',now()-interval '29 days'),
       ('10020003-0000-4000-a000-000000000001','10020003-0000-4000-a000-000000000003','active',1,'running',
        now()-interval '31 days',null),
       ('10020003-0000-4000-a000-000000000002','10020003-0000-4000-a000-000000000004','foreign',1,'completed',
        now()-interval '32 days',now()-interval '31 days');

set local role ojt_alert_intake_fixture;
do $$
begin
    if app.purge_expired_discovery_runs()<>500 then raise exception 'The first purge did not respect its batch'; end if;
    if app.purge_expired_discovery_runs()<>1 then raise exception 'The second purge did not drain the batch'; end if;
    if app.purge_expired_discovery_runs()<>0 then raise exception 'The cleanup was not idempotent'; end if;
    if has_table_privilege(current_user,'app.discovery_runs','DELETE') then raise exception 'The worker has direct delete access'; end if;
end
$$;

reset role;
do $$
begin
    if (select array_agg(run_key order by run_key) from app.discovery_runs
        where user_id in ('10020003-0000-4000-a000-000000000001','10020003-0000-4000-a000-000000000002'))
        <> array['active','foreign','recent'] then
        raise exception 'Cleanup removed an active, recent or foreign run';
    end if;
    if has_function_privilege('ojt_api','app.purge_expired_discovery_runs()','execute') then
        raise exception 'The API can execute retention';
    end if;
end
$$;

rollback;
