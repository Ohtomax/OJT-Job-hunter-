begin;

-- A rule revision remains guarded across restarts. The run ID identifies
-- the current intake only and never conveys permission to send.
create table app.job_ai_guards (
    user_id uuid not null,
    rule_id uuid not null,
    rule_version bigint not null,
    run_id uuid not null,
    primary key(user_id,rule_id),
    foreign key(user_id,rule_id) references app.rules(user_id,id) on delete cascade
);
alter table app.applications add column job_ai_run uuid;
create table app.job_ai_findings (
    user_id uuid not null,
    application_id uuid not null,
    draft_id uuid not null,
    assessment jsonb not null check (jsonb_typeof(assessment)='object'
        and octet_length(assessment::text)<=16384 and assessment ?& array['fit','summary','matches','gaps']
        and assessment->>'fit' in ('recommend','review')),
    created_at timestamptz not null default statement_timestamp(),
    primary key(user_id,application_id),
    foreign key(user_id,application_id) references app.applications(user_id,id) on delete cascade,
    foreign key(user_id,draft_id) references app.drafts(user_id,id) on delete cascade
);
alter table app.job_ai_guards enable row level security;
alter table app.job_ai_guards force row level security;
alter table app.job_ai_findings enable row level security;
alter table app.job_ai_findings force row level security;

grant ojt_review_executor to current_user with admin option;
grant create on schema app to ojt_review_executor;
grant execute on function app.current_workspace(), app.get_automation_settings() to ojt_review_executor;
grant select(active_cv_version_id) on app.profiles to ojt_review_executor;
grant select(mode,min_match_score,daily_email_cap) on app.rules to ojt_review_executor;
grant select on app.job_ai_guards to ojt_review_executor;
grant select,insert,update on app.job_ai_guards to ojt_api;
grant select on app.job_ai_findings to ojt_api;
grant insert on app.job_ai_findings to ojt_review_executor;
grant select(job_ai_run) on app.applications to ojt_api;
grant select(created_by) on app.drafts to ojt_api;
create policy guard_owner on app.job_ai_guards to ojt_api
    using (user_id=app.candidate_subject() and user_id=app.current_workspace())
    with check (user_id=app.candidate_subject() and user_id=app.current_workspace());
create policy guard_local on app.job_ai_guards for select to ojt_review_executor
    using (user_id=app.current_workspace());
create policy finding_owner on app.job_ai_findings for select to ojt_api
    using (user_id=app.candidate_subject() and user_id=app.current_workspace());
create policy finding_write on app.job_ai_findings for insert to ojt_review_executor
    with check (user_id=app.candidate_subject() and user_id=app.current_workspace());

create function app.hold_job_ai_application()
returns trigger language plpgsql security definer set search_path=pg_catalog
as $$
begin
    select g.run_id into new.job_ai_run from app.job_ai_guards g
        where g.user_id=new.user_id and g.rule_id=new.rule_id and g.rule_version=new.rule_version;
    if new.job_ai_run is not null and new.rule_snapshot->>'mode'='auto_send'
        and new.source_snapshot->>'application_method'='direct_email' then
        new.hold_reason := coalesce(new.hold_reason,'ai_review');
    end if;
    return new;
end;
$$;
create trigger hold_job_ai_application before insert on app.applications
    for each row execute function app.hold_job_ai_application();

-- Called in the same transaction as the versioned draft revision. Queue
-- through the existing dispatch service without fabricating human approval.
create function app.finish_job_ai_review(target uuid, previous uuid, revision uuid, run uuid, findings jsonb, automatic boolean)
returns text language plpgsql security definer set search_path=pg_catalog
as $$
declare
    owner_id uuid := app.candidate_subject();
    item app.applications;
    packet app.drafts;
    after_version bigint;
begin
    if owner_id is null or owner_id is distinct from app.current_workspace()
        or (app.get_automation_settings()).discovery_paused then return 'changed'; end if;
    select * into item from app.applications where user_id=owner_id and id=target for update;
    if item.id is null or item.current_draft_id is distinct from revision or item.workflow not in ('needs_review','portal_ready')
        or not exists(select from app.profiles p where p.user_id=owner_id and p.active_cv_version_id=item.cv_version_id)
        or not exists(select from app.rules r where r.user_id=owner_id and r.id=item.rule_id and r.enabled
            and r.version=item.rule_version and r.min_match_score<=item.match_score)
        or not exists(select from app.job_ai_guards g where g.user_id=owner_id and g.rule_id=item.rule_id
            and g.rule_version=item.rule_version and g.run_id=run) then return 'changed'; end if;
    select * into packet from app.drafts where user_id=owner_id and application_id=target and id=$3;
    if packet.id is null or not exists(select from app.drafts prior where prior.user_id=owner_id and prior.application_id=target
        and prior.id=previous and prior.created_by='worker' and prior.revision=packet.revision-1
        and prior.source_id=packet.source_id and prior.source_snapshot->>'content_hash'=packet.source_snapshot->>'content_hash')
        then return 'changed'; end if;
    insert into app.job_ai_findings(user_id,application_id,draft_id,assessment) values(owner_id,target,revision,findings);
    if automatic is not true or item.job_ai_run is distinct from run or item.workflow<>'needs_review'
        or item.hold_reason is not null or item.approved_draft_id is not null or findings->>'fit' is distinct from 'recommend'
        or item.rule_snapshot->>'mode' is distinct from 'auto_send' or item.match_score<=0
        or item.match_evidence->>'empty_requirement_set' is distinct from 'false'
        or packet.source_snapshot->>'application_method' is distinct from 'direct_email'
        or packet.recipient is null or packet.document_review_required or not packet.review_flags <@ array['candidate_authored']::text[]
        or not exists(select from app.drafts d where d.user_id=owner_id and d.id=previous
            and not d.document_review_required and cardinality(d.review_flags)=0)
        or not exists(select from app.rules r where r.user_id=owner_id and r.id=item.rule_id
            and r.mode='auto_send' and r.daily_email_cap>0) then return 'review'; end if;
    update app.applications set workflow='queued' where user_id=owner_id and id=target returning version into after_version;
    insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values(owner_id,'dispatch',concat(target,':',revision),jsonb_build_object('application_id',target,
        'application_version',after_version,'draft_id',revision),statement_timestamp(),5);
    return 'queued';
end;
$$;
alter function app.hold_job_ai_application() owner to ojt_review_executor;
alter function app.finish_job_ai_review(uuid,uuid,uuid,uuid,jsonb,boolean) owner to ojt_review_executor;
revoke execute on function app.hold_job_ai_application(),app.finish_job_ai_review(uuid,uuid,uuid,uuid,jsonb,boolean) from public;
grant execute on function app.finish_job_ai_review(uuid,uuid,uuid,uuid,jsonb,boolean) to ojt_api;
revoke create on schema app from ojt_review_executor;
revoke ojt_review_executor from current_user;
commit;
