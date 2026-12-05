begin;

create role ojt_tracker_executor nologin;
grant ojt_tracker_executor to current_user with admin option;
grant usage, create on schema app to ojt_tracker_executor;
grant execute on function app.candidate_subject() to ojt_tracker_executor;
grant select (id, user_id, workflow, version, status_override), update (status_override)
    on app.applications to ojt_tracker_executor;
grant select (id, user_id, application_id, version, done), update (done, completed_at)
    on app.action_items to ojt_tracker_executor;

create policy tracker_edit_owned_application on app.applications to ojt_tracker_executor
    using (user_id = (select app.candidate_subject())) with check (user_id = (select app.candidate_subject()));
create policy tracker_edit_owned_item on app.action_items to ojt_tracker_executor
    using (user_id = (select app.candidate_subject())) with check (user_id = (select app.candidate_subject()));

create function app.set_tracker_status(application_id uuid, expected bigint, outcome text)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    current_row record;
begin
    if outcome is not null and outcome not in ('applied', 'replied', 'interview_invite', 'assessment', 'rejected', 'withdrawn') then
        return 'invalid';
    end if;
    select a.workflow, a.version, a.status_override into current_row from app.applications a
        where a.user_id = candidate and a.id = $1 for update;
    if not found then return 'missing'; end if;
    if current_row.version is distinct from expected then return 'version'; end if;
    if current_row.workflow not in ('sent', 'portal_submitted') then return 'state'; end if;
    if current_row.status_override is distinct from outcome then
        update app.applications a set status_override = outcome where a.user_id = candidate and a.id = $1;
    end if;
    return 'ok';
end;
$$;

create function app.set_tracker_item_done(application_id uuid, item_id uuid, expected bigint, completed boolean)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    current_row record;
begin
    if completed is null then return 'invalid'; end if;
    select i.version, i.done into current_row from app.action_items i
        where i.user_id = candidate and i.application_id = $1 and i.id = $2 for update;
    if not found then return 'missing'; end if;
    if current_row.version is distinct from expected then return 'version'; end if;
    if current_row.done is distinct from completed then
        update app.action_items i set done = completed, completed_at = case when completed then clock_timestamp() end
        where i.user_id = candidate and i.application_id = $1 and i.id = $2;
    end if;
    return 'ok';
end;
$$;

alter function app.set_tracker_status(uuid, bigint, text) owner to ojt_tracker_executor;
alter function app.set_tracker_item_done(uuid, uuid, bigint, boolean) owner to ojt_tracker_executor;
revoke execute on function app.set_tracker_status(uuid, bigint, text), app.set_tracker_item_done(uuid, uuid, bigint, boolean) from public;
grant execute on function app.set_tracker_status(uuid, bigint, text), app.set_tracker_item_done(uuid, uuid, bigint, boolean) to ojt_api;
revoke create on schema app from ojt_tracker_executor;
revoke ojt_tracker_executor from current_user;

commit;
