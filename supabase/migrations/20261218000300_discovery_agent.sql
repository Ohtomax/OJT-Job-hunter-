begin;

-- Public citations are leads only. Nothing references an application or delivery queue.
create table app.discovery_web_leads (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles(user_id) on delete cascade,
    url text not null check (length(url)<=2048 and url ~ '^https://(jobs[.]lever[.]co|job-boards[.]greenhouse[.]io)/[a-zA-Z0-9_/-]+$'),
    title text not null check (length(title) between 3 and 300),
    first_seen_at timestamptz not null default statement_timestamp(),
    last_seen_at timestamptz not null default statement_timestamp(),
    unique(user_id,url)
);
create index discovery_web_leads_recent on app.discovery_web_leads(user_id,last_seen_at desc,id);
create table app.discovery_job_assessments (
    user_id uuid not null,
    match_id uuid not null,
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    selection_hash text not null check (selection_hash ~ '^[0-9a-f]{64}$'),
    recommendation text not null check (recommendation in ('recommend','review','pass')),
    assessment jsonb not null check (jsonb_typeof(assessment)='object' and octet_length(assessment::text)<=32768
      and assessment ?& array['summary','matches','concerns','gaps','recommendation']
      and assessment->>'recommendation'=recommendation),
    assessed_at timestamptz not null default statement_timestamp(),
    primary key (user_id,match_id),
    foreign key(user_id,match_id) references app.discovery_job_matches(user_id,id) on delete cascade
);
alter table app.discovery_web_leads enable row level security;
alter table app.discovery_web_leads force row level security;
alter table app.discovery_job_assessments enable row level security;
alter table app.discovery_job_assessments force row level security;

grant select,insert(user_id,url,title),update(title,last_seen_at) on app.discovery_web_leads to ojt_api;
grant delete on app.discovery_web_leads to ojt_api;
create policy discovery_web_read on app.discovery_web_leads for select to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy discovery_web_new on app.discovery_web_leads for insert to ojt_api
    with check (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy discovery_web_refresh on app.discovery_web_leads for update to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()));
create policy discovery_web_expired on app.discovery_web_leads for delete to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace())
      and last_seen_at < statement_timestamp()-interval '30 days');

grant select,insert,update(digest,selection_hash,recommendation,assessment,assessed_at)
    on app.discovery_job_assessments to ojt_api;
create policy discovery_assessment_owner on app.discovery_job_assessments to ojt_api
    using (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace()))
    with check (user_id=(select app.candidate_subject()) and user_id=(select app.current_workspace())
      and exists (select 1 from app.discovery_job_decisions d
        where d.user_id=app.current_workspace() and d.id=match_id
          and d.digest=discovery_job_assessments.digest and d.eligible));

commit;
