begin;

create table app.overnight_runs (
    user_id uuid not null references app.profiles(user_id) on delete cascade,
    id uuid not null default gen_random_uuid(),
    state text not null default 'running' check (state in ('running','paused','stopped','complete')),
    generation integer not null default 1 check (generation > 0),
    settings jsonb not null check (jsonb_typeof(settings)='object' and length(settings::text)<=8000),
    started_at timestamptz not null default clock_timestamp(),
    ends_at timestamptz not null,
    due_at timestamptz not null,
    finished_at timestamptz,
    ai_state text not null check (ai_state in ('off','authorized','confirmation_required','disconnected','limited','unavailable')),
    planning_attempts smallint not null default 0 check (planning_attempts between 0 and 8),
    assessment_attempts smallint not null default 0 check (assessment_attempts between 0 and 30),
    primary key (user_id,id),
    check (ends_at > started_at and ends_at <= started_at+interval '24 hours'),
    check ((finished_at is null)=(state in ('running','paused')))
);
create unique index overnight_one_open on app.overnight_runs(user_id) where finished_at is null;
create index overnight_recent on app.overnight_runs(user_id,started_at desc,id);

create table app.overnight_cycles (
    user_id uuid not null,
    run_id uuid not null,
    id uuid not null default gen_random_uuid(),
    generation integer not null,
    started_at timestamptz not null default clock_timestamp(),
    lease_until timestamptz not null,
    finished_at timestamptz,
    state text not null default 'running' check (state in ('running','complete','partial','interrupted')),
    missed integer not null default 0 check (missed between 0 and 96),
    roles text[] not null default '{}' check (cardinality(roles)<=3),
    found integer not null default 0 check (found between 0 and 200),
    added integer not null default 0 check (added between 0 and 200),
    reason text check (reason ~ '^[a-z_]{1,60}$'),
    primary key(user_id,run_id,id),
    foreign key(user_id,run_id) references app.overnight_runs(user_id,id) on delete cascade,
    check ((finished_at is null)=(state='running'))
);
create unique index overnight_one_cycle on app.overnight_cycles(user_id,run_id) where finished_at is null;

create table app.overnight_items (
    user_id uuid not null,
    run_id uuid not null,
    id uuid not null default gen_random_uuid(),
    match_id uuid,
    lead_id uuid,
    assessment text check (assessment in ('recommend','review','pass','strong','possible','weak','unavailable')),
    assessed_revision text check (length(assessed_revision) between 1 and 64),
    prepared boolean not null default false,
    primary key(user_id,run_id,id),
    foreign key(user_id,run_id) references app.overnight_runs(user_id,id) on delete cascade,
    foreign key(user_id,match_id) references app.discovery_job_matches(user_id,id) on delete cascade,
    foreign key(user_id,lead_id) references app.leads(user_id,id) on delete cascade,
    unique(user_id,run_id,match_id),
    unique(user_id,run_id,lead_id),
    check (num_nonnulls(match_id,lead_id)=1),
    check ((assessment is null)=(assessed_revision is null))
);
create index overnight_items_match on app.overnight_items(user_id,match_id) where match_id is not null;
create index overnight_items_lead on app.overnight_items(user_id,lead_id) where lead_id is not null;

alter table app.overnight_runs enable row level security;
alter table app.overnight_runs force row level security;
alter table app.overnight_cycles enable row level security;
alter table app.overnight_cycles force row level security;
alter table app.overnight_items enable row level security;
alter table app.overnight_items force row level security;

create policy overnight_runs_owner on app.overnight_runs to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy overnight_cycles_owner on app.overnight_cycles to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy overnight_items_owner on app.overnight_items to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));

-- Runtime can write only discovery metadata and references.
grant select,insert,update(state,generation,ai_state,due_at,finished_at,planning_attempts,assessment_attempts),delete
    on app.overnight_runs to ojt_api;
grant select,insert,update(state,finished_at,roles,found,added,reason) on app.overnight_cycles to ojt_api;
grant select,insert,update(assessment,assessed_revision,prepared) on app.overnight_items to ojt_api;

commit;
