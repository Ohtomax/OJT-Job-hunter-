begin;

create role ojt_lead_evaluation_executor nologin;
grant ojt_lead_evaluation_executor to current_user with admin option;
grant usage,create on schema app to ojt_lead_evaluation_executor;
grant execute on function app.current_workspace(),app.attached_job(),app.lock_job(uuid,uuid),
    app.finish_job(uuid,uuid,text,timestamptz) to ojt_lead_evaluation_executor;
grant execute on function app.claim_job(text,integer),app.finish_job(uuid,uuid,text,timestamptz) to ojt_lead_evaluation;
grant select on app.leads,app.lead_origins,app.lead_preferences,app.discovery_sources to ojt_lead_evaluation_executor;
grant update (decision,priority,match_reasons,review_flags,preference_version,scorer_version,first_matched_at,
    draft_text,draft_origin,draft_input_digest,draft_needs_review) on app.leads to ojt_lead_evaluation_executor;
grant select (id,user_id,kind,dedupe_key),insert on app.jobs to ojt_lead_evaluation_executor;

create policy lead_evaluation_owner on app.leads to ojt_lead_evaluation_executor
    using (user_id=app.current_workspace() and purge_at>statement_timestamp()) with check (user_id=app.current_workspace());
create policy lead_evaluation_origin on app.lead_origins for select to ojt_lead_evaluation_executor
    using (user_id=app.current_workspace());
create policy lead_evaluation_preferences on app.lead_preferences for select to ojt_lead_evaluation_executor
    using (user_id=app.current_workspace());
create policy lead_evaluation_sources on app.discovery_sources for select to ojt_lead_evaluation_executor
    using (user_id=app.current_workspace() and module in ('freelancer','facebook'));
create policy lead_evaluation_jobs_read on app.jobs for select to ojt_lead_evaluation_executor
    using (user_id=app.current_workspace() and kind='evaluate_lead');
create policy lead_evaluation_jobs_write on app.jobs for insert to ojt_lead_evaluation_executor
    with check (user_id=app.current_workspace() and kind='evaluate_lead');

create function app.lock_lead_preference_revision()
returns trigger language plpgsql set search_path=pg_catalog
as $$
begin
    perform pg_advisory_xact_lock(hashtextextended(concat('lead-preferences:',new.user_id,':',new.module),0));
    return new;
end;
$$;
create trigger lead_preference_revision_lock before insert or update on app.lead_preferences
    for each row execute function app.lock_lead_preference_revision();
revoke execute on function app.lock_lead_preference_revision() from public;

create function app.schedule_lead_evaluation()
returns integer language sql security definer set search_path=pg_catalog
as $$
    with source_leads as (
        select l.id,l.user_id,l.version,l.content_digest,coalesce(p.version,1) as preference,
            concat(l.id,':',l.content_digest,':',coalesce(p.version,1),':',l.version) as job_key
        from app.leads l left join app.lead_preferences p on p.user_id=l.user_id and p.module=l.module
        where l.user_id=app.current_workspace() and l.state not in ('dismissed','do_not_contact','won','lost')
            and l.content_digest is not null and l.preference_version is distinct from coalesce(p.version,1)
            and exists(select from app.lead_origins o
                join app.discovery_sources s on s.user_id=o.user_id and s.id=o.source_id
                where o.user_id=l.user_id and o.lead_id=l.id and s.enabled
                    and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()))
    ), pending as (
        select * from source_leads l where not exists(select from app.jobs j where j.user_id=l.user_id
            and j.kind='evaluate_lead' and j.dedupe_key=l.job_key) order by l.id limit 100
    ), queued as (
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        select l.user_id,'evaluate_lead',l.job_key,jsonb_build_object('lead_id',l.id,'lead_version',l.version,
            'content_digest',l.content_digest,'preference_version',l.preference),statement_timestamp(),5 from pending l
        on conflict (user_id,kind,dedupe_key) do nothing returning id
    ) select count(*)::integer from queued
$$;

create function app.open_lead_evaluation()
returns jsonb language sql stable security definer set search_path=pg_catalog
as $$
    select jsonb_build_object('module',l.module,'title',l.title,'excerpt',l.excerpt,'skills',l.skills,
        'contact_instruction',l.contact_instruction,'availability',l.availability,'expires_at',l.expires_at,
        'posted_at',l.posted_at,'budget_currency',l.budget_currency,'budget_basis',l.budget_basis,
        'budget_min',l.budget_min::text,'budget_max',l.budget_max::text,'filters',coalesce(p.filters,'{}'::jsonb))
    from app.attached_job() j join app.leads l on l.user_id=j.user_id and l.id::text=j.payload->>'lead_id'
    left join app.lead_preferences p on p.user_id=l.user_id and p.module=l.module
    where j.kind='evaluate_lead' and l.version::text=j.payload->>'lead_version'
        and l.content_digest=j.payload->>'content_digest' and coalesce(p.version,1)::text=j.payload->>'preference_version'
        and l.state not in ('dismissed','do_not_contact','won','lost')
        and exists(select from app.lead_origins o
            join app.discovery_sources s on s.user_id=o.user_id and s.id=o.source_id
            where o.user_id=l.user_id and o.lead_id=l.id and s.enabled
                and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()))
$$;

create function app.commit_lead_evaluation(candidate_decision text,candidate_priority integer,
    candidate_reasons text[],candidate_flags text[],generated_draft text)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    item app.leads;
    generated text;
begin
    if lease.id is null or lease.kind<>'evaluate_lead' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    if candidate_decision not in ('matched','review','excluded') or candidate_priority not between 0 and 4
        or cardinality(candidate_reasons)>8 or cardinality(candidate_flags)>8
        or length(generated_draft)>4000 then raise invalid_parameter_value using message='Invalid lead classification'; end if;
    select l.* into item from app.leads l
    where l.user_id=lease.user_id and l.id::text=lease.payload->>'lead_id' for update;
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;
    perform pg_advisory_xact_lock(hashtextextended(concat('lead-preferences:',item.user_id,':',item.module),0));
    if app.open_lead_evaluation() is null then return app.finish_job(lease.id,lease.lease_token,null,null); end if;
    if candidate_decision='matched' and item.contact_instruction is distinct from 'blocked'
        and item.availability<>'closed' and (item.expires_at is null or item.expires_at>statement_timestamp()) then
        generated := generated_draft;
    elsif candidate_decision='matched' then
        candidate_decision := 'excluded';
        candidate_priority := 0;
    end if;
    update app.leads
    set decision=candidate_decision,priority=candidate_priority,match_reasons=candidate_reasons,
        review_flags=case when 'identity_conflict'=any(item.review_flags)
            then array_append(candidate_flags,'identity_conflict') else candidate_flags end,
        preference_version=(lease.payload->>'preference_version')::bigint,scorer_version='lead-v1',
        first_matched_at=coalesce(item.first_matched_at,case when candidate_decision='matched' then statement_timestamp() end),
        draft_text=case when item.draft_origin='user' then item.draft_text else generated end,
        draft_origin=case when item.draft_origin='user' then 'user' when generated is not null then 'generated' end,
        draft_input_digest=case when item.draft_origin='user' then item.draft_input_digest
            when generated is not null then item.content_digest end,
        draft_needs_review=coalesce(item.draft_origin='user' and item.draft_needs_review,false)
    where id=item.id and user_id=item.user_id;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then
        raise serialization_failure using message='Lead evaluation lost its lease';
    end if;
    return true;
end;
$$;

alter function app.schedule_lead_evaluation() owner to ojt_lead_evaluation_executor;
alter function app.open_lead_evaluation() owner to ojt_lead_evaluation_executor;
alter function app.commit_lead_evaluation(text,integer,text[],text[],text) owner to ojt_lead_evaluation_executor;
revoke execute on function app.schedule_lead_evaluation(),app.open_lead_evaluation(),
    app.commit_lead_evaluation(text,integer,text[],text[],text) from public;
grant execute on function app.schedule_lead_evaluation(),app.open_lead_evaluation(),
    app.commit_lead_evaluation(text,integer,text[],text[],text) to ojt_lead_evaluation;
revoke create on schema app from ojt_lead_evaluation_executor;
revoke ojt_lead_evaluation_executor from current_user;
commit;
