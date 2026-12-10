begin;

create table app.local_workspace (
    singleton boolean primary key default true check (singleton),
    workspace_id uuid not null unique
);
alter table app.local_workspace enable row level security;
alter table app.local_workspace force row level security;

create role ojt_workspace_reader nologin;
grant ojt_workspace_reader to current_user with admin option;
grant usage, create on schema app to ojt_workspace_reader;
grant select on app.local_workspace to ojt_workspace_reader;
create policy local_workspace_read on app.local_workspace to ojt_workspace_reader using (true);

create function app.current_workspace()
returns uuid
language sql stable security definer
set search_path = pg_catalog
as $$
    select workspace_id from app.local_workspace where singleton;
$$;
alter function app.current_workspace() owner to ojt_workspace_reader;
revoke execute on function app.current_workspace() from public;
grant execute on function app.current_workspace() to ojt_api;

-- Existing installations retain their profiles until explicitly assigned a workspace.
alter table app.profiles drop constraint profiles_user_id_fkey;
alter table app.local_workspace add foreign key (workspace_id) references app.profiles (user_id);

create or replace function app.candidate_subject()
returns uuid
language sql stable security definer
set search_path = pg_catalog
as $$
    select subject.id
    from (select nullif(current_setting('app.user_id', true), '')::uuid as id) subject
    cross join (select app.current_workspace() as id) workspace
    where workspace.id is null or workspace.id = subject.id;
$$;
alter function app.candidate_subject() owner to ojt_workspace_reader;
revoke create on schema app from ojt_workspace_reader;
revoke ojt_workspace_reader from current_user;

commit;
