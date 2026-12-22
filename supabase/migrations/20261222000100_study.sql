begin;

create table app.study_lessons (
    user_id uuid not null references app.profiles(user_id) on delete cascade,
    id uuid not null default gen_random_uuid(),
    settings jsonb not null check (jsonb_typeof(settings)='object' and length(settings::text)<=2000),
    material jsonb not null check (jsonb_typeof(material)='object' and length(material::text)<=24000),
    created_at timestamptz not null default clock_timestamp(),
    primary key (user_id,id)
);
create index study_recent on app.study_lessons(user_id,created_at desc,id);

create table app.study_attempts (
    user_id uuid not null,
    lesson_id uuid not null,
    id uuid not null,
    practice_from uuid,
    indices smallint[] not null check (cardinality(indices) between 1 and 10 and 0<=all(indices) and 10>all(indices)),
    answers smallint[] not null check (cardinality(answers)=cardinality(indices) and 0<=all(answers) and 4>all(answers)),
    correct smallint not null check (correct between 0 and cardinality(answers)),
    created_at timestamptz not null default clock_timestamp(),
    primary key (user_id,lesson_id,id),
    foreign key (user_id,lesson_id) references app.study_lessons(user_id,id) on delete cascade,
    foreign key (user_id,lesson_id,practice_from) references app.study_attempts(user_id,lesson_id,id),
    check (practice_from is distinct from id)
);
create index study_history on app.study_attempts(user_id,lesson_id,created_at desc,id);

alter table app.study_lessons enable row level security;
alter table app.study_lessons force row level security;
alter table app.study_attempts enable row level security;
alter table app.study_attempts force row level security;
create policy study_lessons_owner on app.study_lessons to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy study_attempts_owner on app.study_attempts to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
grant select,insert on app.study_lessons,app.study_attempts to ojt_api;

commit;
