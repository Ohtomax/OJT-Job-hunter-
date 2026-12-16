begin;

-- Page discovery has its own intake leases. Job-rule scheduling and the
-- discovery catalog sync must leave owner-registered group rows alone.
alter table app.discovery_sources drop constraint discovery_sources_check2;
alter table app.discovery_sources add constraint discovery_source_method_scope check (
    module='jobs' or method in ('alert','fixture') or (
        method='browser' and not simulated and platform=module and (
          (module='freelancer' and adapter_id='freelancer_web' and scope='https://www.freelancer.com/jobs/web-development/')
          or (module='facebook' and adapter_id ~ '^fb_[a-f0-9]{40}$'
              and scope ~ '^https://www[.]facebook[.]com/groups/[a-z0-9][a-z0-9._-]{0,79}/$')
        )
    )
);
create policy keep_group_catalog on app.discovery_sources as restrictive to ojt_discovery_executor
    using (not (module='facebook' and method='browser'));
create policy separate_page_runs on app.discovery_runs as restrictive to ojt_discovery_executor
    using (run_key not like 'page:%');

grant ojt_discovery_control_executor,ojt_alert_executor to current_user with admin option;
grant create on schema app to ojt_discovery_control_executor,ojt_alert_executor;
grant insert on app.discovery_sources to ojt_discovery_control_executor;
create policy page_focus_control on app.jobs for select to ojt_discovery_control_executor
    using (kind='ingest_alert' and payload ? 'page' and user_id=app.candidate_subject());

create function app.add_facebook_group(root text)
returns uuid language plpgsql security definer set search_path=pg_catalog
as $$
declare
    owner uuid := app.current_workspace();
    identifier text := 'fb_'||left(encode(sha256(convert_to(root,'UTF8')),'hex'),40);
    result uuid;
begin
    if owner is null or app.candidate_subject() is distinct from owner or root is null
        or root !~ '^https://www[.]facebook[.]com/groups/[a-z0-9][a-z0-9._-]{0,79}/$'
        or strpos(root,'..')>0 then return null; end if;
    perform pg_advisory_xact_lock(hashtextextended('group-pages:'||owner,0));
    select id into result from app.discovery_sources where user_id=owner and adapter_id=identifier;
    if found then return result; end if;
    if (select count(*) from app.discovery_sources where user_id=owner and module='facebook' and method='browser')>=50
        then return null; end if;
    insert into app.discovery_sources(user_id,adapter_id,module,platform,method,name,scope,simulated,
        catalog_revision,reviewed_at,interval_minutes)
    values(owner,identifier,'facebook','facebook','browser','Facebook · '||split_part(root,'/',5),root,false,
        encode(sha256(convert_to('facebook_page_v1:'||root,'UTF8')),'hex'),statement_timestamp(),60)
    returning id into result;
    return result;
end;
$$;
alter function app.add_facebook_group(text) owner to ojt_discovery_control_executor;
revoke execute on function app.add_facebook_group(text) from public;
grant execute on function app.add_facebook_group(text) to ojt_api;

grant select (id,state,payload,lease_until) on app.jobs to ojt_alert_executor;
grant update (status,reason,finished_at,active_job_id,active_attempt,focus_requested_until,actual_browser_mode,
    accepted_count,duplicate_count,incomplete_count,rejected_count,committed_pages) on app.discovery_runs to ojt_alert_executor;
create policy page_sources on app.discovery_sources to ojt_alert_executor
    using (user_id=app.current_workspace() and module in ('facebook','freelancer') and method='browser');
create policy page_runs_read on app.discovery_runs for select to ojt_alert_executor
    using (user_id=app.current_workspace() and run_key like 'page:%');
create policy page_runs_insert on app.discovery_runs for insert to ojt_alert_executor
    with check (user_id=app.current_workspace() and run_key like 'page:%');
create policy page_runs_update on app.discovery_runs for update to ojt_alert_executor
    using (user_id=app.current_workspace() and run_key like 'page:%');

create function app.schedule_lead_pages()
returns void language plpgsql security definer set search_path=pg_catalog
as $$
declare
    owner uuid := app.current_workspace();
    source app.discovery_sources;
    receipt text;
    run_id uuid;
begin
    if owner is null then return; end if;
    perform pg_advisory_xact_lock(hashtextextended('page-scan:'||owner,0));
    update app.discovery_runs r set status='failed',reason='scan_interrupted',finished_at=statement_timestamp(),
        active_job_id=null,active_attempt=null,focus_requested_until=null
    where r.user_id=owner and r.run_key like 'page:%' and r.finished_at is null
        and not exists(select from app.jobs j where j.id=r.active_job_id and j.kind='ingest_alert'
            and (j.state='pending' or (j.state='running' and j.lease_until>statement_timestamp())));
    if exists(select from app.automation_settings where user_id=owner and discovery_paused) then return; end if;
    -- At most one page per platform per minute, including across restarts.
    for source in select s.* from app.discovery_sources s where s.user_id=owner and s.enabled
        and s.method='browser' and s.module in ('freelancer','facebook')
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp())
        and (s.next_due_at is null or s.next_due_at<=statement_timestamp())
        and not exists(select from app.discovery_runs b where b.user_id=owner and b.source_id=s.id
            and b.source_revision=s.version and b.status='failed' and b.reason in
                ('browser_login_required','browser_challenge','browser_layout_unavailable',
                 'provider_authorization_required','source_redirect_denied','source_review_unavailable'))
        and not exists(select from app.discovery_runs r join app.discovery_sources x on x.id=r.source_id
            where x.platform=s.platform and r.user_id=owner and r.run_key like 'page:%'
            and (r.started_at>statement_timestamp()-interval '1 minute' or r.finished_at is null))
        order by s.next_due_at nulls first,s.id limit 1 for update of s
    loop
        run_id := gen_random_uuid();
        receipt := encode(sha256(convert_to(run_id::text,'UTF8')),'hex');
        with queued as (
            insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
            values(owner,'ingest_alert','page:'||receipt,jsonb_build_object('page',true,'source_id',source.id,
                'source_revision',source.version,'adapter_id',source.adapter_id,'module',source.module,
                'run_id',run_id,'receipt',receipt),statement_timestamp(),1) returning id
        )
        insert into app.discovery_runs(id,user_id,source_id,source_revision,run_key,active_job_id,active_attempt)
            select run_id,owner,source.id,source.version,'page:'||receipt,id,1 from queued;
        update app.discovery_sources set next_due_at=statement_timestamp()+make_interval(mins=>source.interval_minutes)
            where id=source.id and user_id=owner;
    end loop;
end;
$$;

-- Return only the current lease's target. Recheck at cancellation polls and commit.
create function app.lead_page_control()
returns table(root text,revision text,mode text,focus boolean)
language plpgsql security definer set search_path=pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    active app.discovery_runs;
begin
    if lease.kind is distinct from 'ingest_alert' or lease.payload->>'page' is distinct from 'true'
       or not app.lock_job(lease.id,lease.lease_token) then return; end if;
    select s.scope,s.catalog_revision into root,revision from app.discovery_sources s
    where s.user_id=lease.user_id and s.id::text=lease.payload->>'source_id' and s.enabled and s.method='browser'
        and s.version::text=lease.payload->>'source_revision' and s.module=lease.payload->>'module'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp())
        and not exists(select from app.automation_settings where user_id=s.user_id and discovery_paused) for share;
    if not found then return; end if;
    select r.* into active from app.discovery_runs r
    where r.user_id=lease.user_id and r.active_job_id=lease.id and r.active_attempt=lease.attempts
        and r.id::text=lease.payload->>'run_id' and r.run_key='page:'||(lease.payload->>'receipt')
        and r.finished_at is null and r.cancel_requested_at is null for update;
    if not found then return; end if;
    mode := coalesce(active.actual_browser_mode,(select browser_mode from app.automation_settings
        where user_id=lease.user_id),'background');
    focus := coalesce(active.focus_requested_until>statement_timestamp(),false);
    if active.actual_browser_mode is null or active.focus_requested_until is not null then
        update app.discovery_runs set actual_browser_mode=mode,focus_requested_until=null where id=active.id;
    end if;
    return next;
end;
$$;

create function app.end_lead_page(code text)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
declare lease app.jobs := app.attached_job();
begin
    if lease.kind is distinct from 'ingest_alert' or lease.payload->>'page' is distinct from 'true'
        or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    update app.discovery_runs set status=case when code in ('scan_cancelled','browser_closed') or cancel_requested_at is not null
        then 'cancelled' else 'failed' end,reason=code,finished_at=statement_timestamp(),
        active_job_id=null,active_attempt=null,focus_requested_until=null
    where user_id=lease.user_id and active_job_id=lease.id and finished_at is null;
    return app.finish_job(lease.id,lease.lease_token,null,null);
end;
$$;
alter function app.schedule_lead_pages() owner to ojt_alert_executor;
alter function app.lead_page_control() owner to ojt_alert_executor;
alter function app.end_lead_page(text) owner to ojt_alert_executor;
revoke execute on function app.schedule_lead_pages(),app.lead_page_control(),app.end_lead_page(text) from public;
grant execute on function app.schedule_lead_pages(),app.lead_page_control(),app.end_lead_page(text) to ojt_alert_intake;

-- Preserve the receipt transaction for alerts. Page leases finish their existing run instead.
create or replace function app.commit_lead_alert_receipt(delivery_at timestamptz, entries jsonb, incomplete integer, rejected integer, retention integer)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    module_name text := app.lead_alert_module();
    source app.discovery_sources;
    run_key_value text := 'alert:'||(lease.payload->>'receipt');
    item record;
    existing app.leads;
    match_ids uuid[];
    preferences bigint;
    stored app.leads;
    duplicates integer := 0;
    accepted integer := 0;
begin
    if module_name is null or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    if delivery_at is null or jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries)>100
        or least(incomplete,rejected)<0 or num_nulls(incomplete,rejected,retention)>0
        or jsonb_array_length(entries)+incomplete+rejected>100 or retention not between 1 and 90 then
        raise invalid_parameter_value using message='Invalid lead receipt';
    end if;
    select s.* into source from app.discovery_sources s
    where s.user_id=lease.user_id and s.id::text=lease.payload->>'source_id' and s.enabled
        and s.version::text=lease.payload->>'source_revision' and s.module=module_name
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()) for share;
    if not found then return false; end if;
    if source.method='browser' and (retention>7 or not exists(select from app.lead_page_control())) then
        return false;
    end if;
    perform pg_advisory_xact_lock(hashtextextended(concat('lead-alert:',source.user_id,':',module_name),0));
    perform app.purge_expired_leads();
    if exists(select from app.discovery_runs r where r.user_id=source.user_id and r.source_id=source.id and r.run_key=run_key_value) then
        return app.finish_job(lease.id,lease.lease_token,null,null);
    end if;
    select version into preferences from app.lead_preferences where user_id=source.user_id and module=module_name;
    for item in select * from jsonb_to_recordset(entries) e(
        identity_key text,link_digest text,link text,stable_id boolean,title text,excerpt text,skills text[],
        budget_currency text,budget_basis text,budget_min numeric,budget_max numeric,contact_instruction text,
        availability text,posted_at timestamptz,expires_at timestamptz,content_digest text
    ) order by identity_key
    loop
        if item.identity_key !~ '^[a-f0-9]{64}$' or item.link_digest !~ '^[a-f0-9]{64}$'
            or item.content_digest !~ '^[a-f0-9]{64}$' or num_nulls(item.identity_key,item.link_digest,item.content_digest)>0 then
            raise invalid_parameter_value using message='Invalid lead identity';
        end if;
        select array_agg(l.id order by l.id) into match_ids from app.leads l
        where l.user_id=source.user_id and l.module=module_name and (
            l.identity_key=item.identity_key or l.identity_aliases && array[item.identity_key,item.link_digest]
            or exists(select from app.lead_origins o where o.user_id=l.user_id and o.lead_id=l.id
                and o.link_digest=item.link_digest)
        );
        if cardinality(match_ids)>1 then
            update app.leads set review_flags=array_append(review_flags,'identity_conflict')
            where id=any(match_ids) and user_id=source.user_id and state<>'do_not_contact'
                and not 'identity_conflict'=any(review_flags) and cardinality(review_flags)<8;
            incomplete := incomplete+1;
            continue;
        end if;
        select * into existing from app.leads where user_id=source.user_id and id=match_ids[1] for update;
        if found and (existing.state in ('do_not_contact','dismissed','won','lost')
            or existing.last_seen_at>delivery_at) then
            duplicates := duplicates+1;
            continue;
        end if;
        if existing.id is null then
            insert into app.leads(user_id,module,identity_key,identity_aliases,title,excerpt,skills,budget_currency,budget_basis,
                budget_min,budget_max,contact_instruction,availability,posted_at,expires_at,content_digest,
                first_seen_at,last_seen_at,purge_at,retention_days)
            values(source.user_id,module_name,item.identity_key,array[item.link_digest],item.title,item.excerpt,
                coalesce(item.skills,'{}'),item.budget_currency,item.budget_basis,item.budget_min,item.budget_max,item.contact_instruction,
                coalesce(item.availability,'unknown'),item.posted_at,item.expires_at,item.content_digest,delivery_at,delivery_at,
                delivery_at+make_interval(days=>retention),retention)
            returning * into stored;
        elsif existing.content_digest=item.content_digest and existing.identity_key=item.identity_key
                and item.link_digest=any(existing.identity_aliases) then
            stored := existing;
        else
            update app.leads
            set identity_key=case when item.stable_id then item.identity_key else existing.identity_key end,
                identity_aliases=(select array_agg(value) from (
                    select distinct value from unnest(existing.identity_aliases||array[existing.identity_key,item.link_digest]) value
                    order by value limit 8
                ) aliases),
                title=item.title,excerpt=item.excerpt,skills=coalesce(item.skills,'{}'),budget_currency=item.budget_currency,
                budget_basis=item.budget_basis,budget_min=item.budget_min,budget_max=item.budget_max,
                contact_instruction=item.contact_instruction,availability=coalesce(item.availability,'unknown'),
                posted_at=item.posted_at,expires_at=item.expires_at,content_digest=item.content_digest,last_seen_at=delivery_at,
                retention_days=least(existing.retention_days,retention),
                purge_at=least(existing.purge_at,delivery_at+make_interval(days=>retention)),
                draft_text=case when item.contact_instruction is distinct from 'blocked' and existing.draft_origin='user'
                    then existing.draft_text end,
                draft_origin=case when item.contact_instruction is distinct from 'blocked' and existing.draft_origin='user' then 'user' end,
                draft_needs_review=coalesce(existing.draft_origin='user',false)
            where user_id=source.user_id and id=existing.id
            returning * into stored;
        end if;
        insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at)
        values(source.user_id,module_name,stored.id,source.id,item.identity_key,item.link,item.link_digest,item.content_digest,delivery_at)
        on conflict (user_id,source_id,external_key) do update
        set link=excluded.link,content_digest=excluded.content_digest,link_digest=excluded.link_digest,observed_at=excluded.observed_at
        where app.lead_origins.lead_id=excluded.lead_id and app.lead_origins.observed_at<excluded.observed_at;
        if stored.id=existing.id and stored.version=existing.version then
            duplicates := duplicates+1;
        else
            accepted := accepted+1;
            insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
            values(source.user_id,'evaluate_lead',
                concat(stored.id,':',stored.content_digest,':',coalesce(preferences,1),':',stored.version),
                jsonb_build_object('lead_id',stored.id,'lead_version',stored.version,'content_digest',stored.content_digest,
                    'preference_version',coalesce(preferences,1)),statement_timestamp(),5)
            on conflict (user_id,kind,dedupe_key) do nothing;
        end if;
    end loop;

    if source.method='browser' then
        update app.discovery_runs set status=case when incomplete>0 then 'partial' else 'completed' end,
            finished_at=statement_timestamp(),accepted_count=accepted,duplicate_count=duplicates,
            incomplete_count=incomplete,rejected_count=rejected,committed_pages=1,
            active_job_id=null,active_attempt=null,focus_requested_until=null,
            reason=case when incomplete>0 then 'incomplete_page' end
        where user_id=source.user_id and source_id=source.id and active_job_id=lease.id
            and run_key='page:'||(lease.payload->>'receipt') and finished_at is null;
        if not found then raise serialization_failure using message='Page scan lost its lease'; end if;
    else
        insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,finished_at,delivered_at,
            accepted_count,duplicate_count,incomplete_count,rejected_count,reason)
        values(source.user_id,source.id,source.version,run_key_value,
            case when incomplete+rejected>0 then 'partial' else 'completed' end,
            statement_timestamp(),delivery_at,accepted,duplicates,incomplete,rejected,
            case when incomplete>0 then 'insufficient_alert' end);
    end if;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then
        raise serialization_failure using message='Lead receipt lost its lease';
    end if;
    return true;
end;
$$;

revoke create on schema app from ojt_discovery_control_executor,ojt_alert_executor;
revoke ojt_discovery_control_executor,ojt_alert_executor from current_user;
commit;
