-- Disposable fixtures only. No adapters or pages are opened.
begin;
insert into app.profiles(user_id) values ('20620000-0000-4000-a000-000000000001');
insert into app.local_workspace(workspace_id) values ('20620000-0000-4000-a000-000000000001');
insert into app.rules(user_id,id,name,target_titles,request_digest)
values ('20620000-0000-4000-a000-000000000001',gen_random_uuid(),'Shared',array['Developer'],decode(repeat('00',32),'hex'));

insert into app.discovery_sources(user_id,adapter_id,module,platform,method,name,scope,simulated,
    catalog_revision,reviewed_at,interval_minutes,enabled)
select app.current_workspace(),p||'_web_ph','jobs',p,'browser',p,'Synthetic test',false,
    repeat('a',64),now()-interval '60 days',60,true from unnest(array['linkedin','jobstreet']) p;
insert into app.discovery_runs(user_id,source_id,run_key,source_revision,status,reason,started_at,finished_at)
select user_id,id,'old',version,'failed','provider_authorization_required',now()-interval '32 days',now()-interval '31 days'
from app.discovery_sources where user_id=app.current_workspace() and adapter_id='jobstreet_web_ph';
set local role ojt_alert_intake_fixture;
do $$
begin
    if app.purge_expired_discovery_runs()<>1 then raise exception 'old failure was not purged'; end if;
end
$$;
reset role;
update app.discovery_sources set interval_minutes=120,next_due_at=null
    where user_id=app.current_workspace() and adapter_id='jobstreet_web_ph';
do $$
begin
    if not exists(select from app.discovery_sources where adapter_id='jobstreet_web_ph'
        and suspended_reason='provider_authorization_required' and version>1)
        then raise exception 'schedule edit or cleanup cleared the block'; end if;
    if has_function_privilege('ojt_api','app.record_board_diagnostics(text,integer,integer,integer,text,integer)','execute')
        then raise exception 'API can write diagnostics'; end if;
end
$$;
set local role ojt_discovery_worker_fixture;
do $$
begin
    if app.schedule_registered_discovery(array['jobstreet_web_ph'])<>0 then raise exception 'retried a block'; end if;
    if app.schedule_registered_discovery(array['linkedin_web_ph'])<>1 then raise exception 'blocked a sibling'; end if;
    if app.schedule_registered_discovery(array['linkedin_web_ph'])<>0 then raise exception 'scheduled twice'; end if;
end
$$;
reset role;
-- A batch that first obtained an admitted job and then encountered a challenge
-- retains its accepted count but cannot schedule again after the reporting cycle.
update app.discovery_runs set status='completed',accepted_count=1,finished_at=statement_timestamp(),
    diagnostics='{"stage":"detail_body","barrier":"browser_challenge","details":2,"http_status":200,"cards":3,"parser":"ph_web_v1"}'
where source_id in (select id from app.discovery_sources where adapter_id='linkedin_web_ph'
    and user_id=app.current_workspace()) and finished_at is null;
do $$
begin
    if not exists(select from app.discovery_runs r join app.discovery_sources s on s.id=r.source_id
        where s.user_id=app.current_workspace() and s.adapter_id='linkedin_web_ph'
          and r.status='partial' and r.accepted_count=1 and r.reason='browser_challenge'
          and s.suspended_reason='browser_challenge' and s.next_due_at is null)
        then raise exception 'partial refusal was not suspended'; end if;
end
$$;
update app.discovery_sources set enabled=false where adapter_id='jobstreet_web_ph' and user_id=app.current_workspace();
update app.discovery_sources set enabled=true where adapter_id='jobstreet_web_ph' and user_id=app.current_workspace();
set local role ojt_discovery_worker_fixture;
do $$
begin
    if app.schedule_registered_discovery(array['jobstreet_web_ph'])<>1 then raise exception 'review could not resume'; end if;
    if app.schedule_registered_discovery(array['linkedin_web_ph'])<>0 then raise exception 'resumed sibling'; end if;
end
$$;
rollback;
