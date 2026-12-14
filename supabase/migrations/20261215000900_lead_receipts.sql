begin;

create role ojt_lead_evaluation nologin;
grant usage on schema app to ojt_lead_evaluation;
grant ojt_alert_executor,ojt_queue_executor to current_user with admin option;
grant create on schema app to ojt_alert_executor,ojt_queue_executor;

alter table app.jobs drop constraint jobs_kind_check;
alter table app.jobs add constraint jobs_kind_check check (kind in (
    'parse_cv','discover','evaluate','tailor','render_letter','dispatch','reconcile','poll_thread',
    'extract_reply','check_document','ingest_alert','evaluate_lead'
));

create or replace function app.worker_handles(job_kind text)
returns boolean language sql stable set search_path=pg_catalog
as $$
    select case job_kind
        when 'ingest_alert' then pg_has_role(session_user,'ojt_alert_intake','member')
        when 'evaluate_lead' then pg_has_role(session_user,'ojt_lead_evaluation','member')
        when 'check_document' then pg_has_role(session_user,'ojt_document_check','member')
        when 'parse_cv' then pg_has_role(session_user,'ojt_cv','member')
        when 'discover' then pg_has_role(session_user,'ojt_discovery','member')
        when 'evaluate' then pg_has_role(session_user,'ojt_discovery','member')
        when 'tailor' then pg_has_role(session_user,'ojt_tailoring','member')
        when 'render_letter' then pg_has_role(session_user,'ojt_tailoring','member')
        when 'dispatch' then pg_has_role(session_user,'ojt_dispatch','member')
        when 'reconcile' then pg_has_role(session_user,'ojt_reconcile','member')
        when 'poll_thread' then pg_has_role(session_user,'ojt_mail_poll','member')
        when 'extract_reply' then pg_has_role(session_user,'ojt_reply','member')
        else false
    end
$$;

create function app.lead_alert_module()
returns text language sql stable security definer set search_path=pg_catalog
as $$
    select j.payload->>'module' from app.attached_job() j where j.kind='ingest_alert'
        and j.user_id=app.current_workspace() and j.payload->>'module' in ('freelancer','facebook')
$$;
alter function app.lead_alert_module() owner to ojt_alert_executor;
revoke execute on function app.lead_alert_module() from public;

grant select,insert,update on app.leads,app.lead_origins to ojt_alert_executor;
grant delete on app.leads to ojt_alert_executor;
grant select on app.lead_preferences to ojt_alert_executor;
create policy lead_alert_leads on app.leads to ojt_alert_executor
    using (user_id=app.current_workspace() and module=app.lead_alert_module())
    with check (user_id=app.current_workspace() and module=app.lead_alert_module());
create policy lead_retention_read on app.leads for select to ojt_alert_executor
    using (user_id=app.current_workspace() and purge_at<=statement_timestamp());
create policy lead_retention_delete on app.leads for delete to ojt_alert_executor
    using (user_id=app.current_workspace() and purge_at<=statement_timestamp());
create policy lead_alert_origins on app.lead_origins to ojt_alert_executor
    using (user_id=app.current_workspace() and module=app.lead_alert_module())
    with check (user_id=app.current_workspace() and module=app.lead_alert_module());
create policy lead_alert_preferences on app.lead_preferences for select to ojt_alert_executor
    using (user_id=app.current_workspace() and module=app.lead_alert_module());
create policy lead_alert_evaluation_read on app.jobs for select to ojt_alert_executor
    using (user_id=app.current_workspace() and app.lead_alert_module() is not null and kind='evaluate_lead');
create policy lead_alert_evaluation_insert on app.jobs for insert to ojt_alert_executor
    with check (user_id=app.current_workspace() and app.lead_alert_module() is not null and kind='evaluate_lead');

create function app.purge_expired_leads()
returns void language sql security definer set search_path=pg_catalog
as $$
    delete from app.leads where user_id=app.current_workspace() and purge_at<=statement_timestamp()
        and id in (select id from app.leads where user_id=app.current_workspace() and purge_at<=statement_timestamp()
            order by purge_at,id limit 100)
$$;

create function app.commit_lead_alert_receipt(delivery_at timestamptz, entries jsonb, incomplete integer, rejected integer, retention integer)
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

    insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,finished_at,delivered_at,
        accepted_count,duplicate_count,incomplete_count,rejected_count,reason)
    values(source.user_id,source.id,source.version,run_key_value,
        case when incomplete+rejected>0 then 'partial' else 'completed' end,
        statement_timestamp(),delivery_at,accepted,duplicates,incomplete,rejected,
        case when incomplete>0 then 'insufficient_alert' end);
    if not app.finish_job(lease.id,lease.lease_token,null,null) then
        raise serialization_failure using message='Lead receipt lost its lease';
    end if;
    return true;
end;
$$;

alter function app.commit_lead_alert_receipt(timestamptz,jsonb,integer,integer,integer) owner to ojt_alert_executor;
alter function app.purge_expired_leads() owner to ojt_alert_executor;
revoke execute on function app.commit_lead_alert_receipt(timestamptz,jsonb,integer,integer,integer),
    app.purge_expired_leads() from public;
grant execute on function app.commit_lead_alert_receipt(timestamptz,jsonb,integer,integer,integer),
    app.purge_expired_leads() to ojt_alert_intake;
revoke create on schema app from ojt_alert_executor,ojt_queue_executor;
revoke ojt_alert_executor,ojt_queue_executor from current_user;
commit;
