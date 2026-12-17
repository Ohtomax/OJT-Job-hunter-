begin;

-- Present only for the new, explicitly scoped automatic channel. A stored row
-- alone is never sufficient. Its API session must still own the run lock.
create table app.job_auto_intents (
    user_id uuid not null,
    application_id uuid not null,
    draft_id uuid not null,
    run_id uuid not null,
    source_version bigint not null,
    daily_cap integer not null check (daily_cap between 1 and 5),
    backend_pid integer not null,
    mailbox_id uuid not null,
    valid_until timestamptz not null,
    created_at timestamptz not null default statement_timestamp(),
    primary key (user_id, application_id),
    foreign key (user_id, application_id) references app.applications(user_id,id) on delete cascade,
    foreign key (user_id, draft_id) references app.drafts(user_id,id) on delete cascade,
    check (valid_until <= created_at + interval '24 hours')
);
create index job_auto_run on app.job_auto_intents(user_id,run_id);
alter table app.job_auto_intents enable row level security;
alter table app.job_auto_intents force row level security;
grant select,insert on app.job_auto_intents to ojt_api;
create policy job_auto_owner on app.job_auto_intents to ojt_api
    using (user_id=app.candidate_subject() and user_id=app.current_workspace())
    with check (user_id=app.candidate_subject() and user_id=app.current_workspace());
grant select on app.job_auto_intents to ojt_dispatch_executor;
grant select(user_id,discovery_paused) on app.automation_settings to ojt_dispatch_executor;
grant select(active_cv_version_id) on app.profiles to ojt_dispatch_executor;
grant select(version,last_seen_at,platform) on app.listing_sources to ojt_dispatch_executor;
create policy job_auto_dispatch on app.job_auto_intents for select to ojt_dispatch_executor
    using (user_id=(select app.worker_subject(array['dispatch'])));
create policy job_auto_pause on app.automation_settings for select to ojt_dispatch_executor
    using (user_id=(select app.worker_subject(array['dispatch'])));

-- Runs under admit_dispatch's role and profile, application, source and rule
-- locks. A rejection rolls back the admission, including quota reservation.
create function app.check_job_auto_intent() returns trigger
language plpgsql set search_path=pg_catalog
as $$
declare
    intent app.job_auto_intents;
    item app.applications;
begin
    select * into intent from app.job_auto_intents
        where user_id=new.user_id and application_id=new.application_id;
    if not found then return new; end if;
    select * into item from app.applications where user_id=new.user_id and id=new.application_id;
    -- A later, explicit manual approval uses the normal approval path.
    if item.approved_draft_id = new.draft_id then return new; end if;
    if item.job_ai_run is distinct from intent.run_id or new.draft_id is distinct from intent.draft_id
        or new.gmail_connection_id is distinct from intent.mailbox_id
        or tg_op <> 'INSERT' or intent.valid_until <= clock_timestamp() or item.match_score < 70
        or not exists (select from pg_catalog.pg_locks where locktype='advisory' and granted
            and pid=intent.backend_pid and classid=17715 and objsubid=2
            and objid=(hashtext(intent.run_id::text)::bigint & 4294967295)::oid)
        or not exists (select from app.profiles where user_id=new.user_id and active_cv_version_id=item.cv_version_id)
        or not exists (select from app.rules where user_id=new.user_id and id=item.rule_id
            and version=item.rule_version and enabled and mode='auto_send')
        or exists (select from app.automation_settings where user_id=new.user_id and discovery_paused)
        or not exists (select from app.listing_sources where user_id=new.user_id and id=item.selected_source_id
            and version=intent.source_version and is_current and availability='open'
            and platform in ('linkedin','jobstreet') and last_seen_at>clock_timestamp()-interval '24 hours')
        or (select count(*) from app.dispatches where user_id=new.user_id
            and charge_window_start=new.charge_window_start and state in ('accepted','unknown','in_flight')) >= intent.daily_cap
    then
        raise exception using errcode='PJA01', message='Automatic application requires review';
    end if;
    return new;
end;
$$;
revoke execute on function app.check_job_auto_intent() from public;
create trigger check_job_auto_intent before insert or update of state on app.dispatches
    for each row when (new.state='in_flight')
    execute function app.check_job_auto_intent();

commit;
