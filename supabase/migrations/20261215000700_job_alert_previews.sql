begin;

create table app.job_alert_previews (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null,
    source_id uuid not null,
    item_key text not null check (item_key ~ '^[a-f0-9]{64}$'),
    employer text not null check (length(employer) between 1 and 255),
    title text not null check (length(title) between 1 and 255),
    link text not null check (length(link)<=4096 and link like 'https://%'),
    received_at timestamptz not null,
    reason text not null default 'insufficient_requirements' check (reason='insufficient_requirements'),
    purge_at timestamptz not null check (purge_at>received_at and purge_at<=received_at+interval '7 days'),
    created_at timestamptz not null default statement_timestamp(),
    version bigint not null default 1 check (version>0),
    updated_at timestamptz not null default statement_timestamp(),
    unique (user_id,id),
    unique (user_id,source_id,item_key),
    foreign key (user_id,source_id) references app.discovery_sources(user_id,id) on delete restrict
);
create index job_alert_preview_order_idx on app.job_alert_previews(user_id,source_id,received_at desc,id desc);
create index job_alert_preview_retention_idx on app.job_alert_previews(user_id,purge_at);
create trigger job_alert_previews_version before update on app.job_alert_previews
    for each row execute function app.advance_row_version();
alter table app.job_alert_previews enable row level security;
alter table app.job_alert_previews force row level security;
grant select on app.job_alert_previews to ojt_api;
create policy job_alert_previews_owner on app.job_alert_previews for select to ojt_api
    using (user_id=app.candidate_subject() and purge_at>statement_timestamp());

grant ojt_alert_executor to current_user with admin option;
grant create on schema app to ojt_alert_executor;
create function app.job_alert_subject()
returns uuid language sql stable security definer set search_path=pg_catalog
as $$
    select j.user_id from app.attached_job() j
    where j.kind='ingest_alert' and j.payload->>'module'='jobs' and j.user_id=app.current_workspace()
$$;
alter function app.job_alert_subject() owner to ojt_alert_executor;
revoke execute on function app.job_alert_subject() from public;

grant select,insert,update,delete on app.job_alert_previews to ojt_alert_executor;
create policy job_alert_preview_worker on app.job_alert_previews to ojt_alert_executor
    using (user_id=app.job_alert_subject()) with check (user_id=app.job_alert_subject());
create policy job_alert_preview_purge on app.job_alert_previews for delete to ojt_alert_executor
    using (user_id=app.current_workspace() and purge_at<=statement_timestamp());
create policy job_alert_preview_purge_read on app.job_alert_previews for select to ojt_alert_executor
    using (user_id=app.current_workspace() and purge_at<=statement_timestamp());
grant select,insert,update on app.opportunities,app.listing_sources to ojt_alert_executor;
create policy job_alert_opportunity_worker on app.opportunities to ojt_alert_executor
    using (user_id=app.job_alert_subject()) with check (user_id=app.job_alert_subject());
create policy job_alert_listing_worker on app.listing_sources to ojt_alert_executor
    using (user_id=app.job_alert_subject()) with check (user_id=app.job_alert_subject() and recruiter_email is null);
create policy job_alert_evaluation_read on app.jobs for select to ojt_alert_executor
    using (user_id=app.job_alert_subject() and kind='evaluate');
create policy job_alert_evaluation_insert on app.jobs for insert to ojt_alert_executor
    with check (user_id=app.job_alert_subject() and kind='evaluate');
grant select (user_id,active_cv_version_id) on app.profiles to ojt_alert_executor;
create policy job_alert_cv_version on app.profiles for select to ojt_alert_executor
    using (user_id=app.job_alert_subject());

create function app.commit_job_alert_receipt(delivery_at timestamptz, observations jsonb, previews jsonb,
    skipped integer, rejected integer, duplicates integer)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    source app.discovery_sources;
    item record;
    run_key_value text := 'alert:'||(lease.payload->>'receipt');
    opportunity uuid;
    observation_id uuid;
    previous_source app.listing_sources;
    cv_id uuid;
    accepted integer := 0;
begin
    if app.job_alert_subject() is null or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    if delivery_at is null or jsonb_typeof(observations) is distinct from 'array' or jsonb_typeof(previews) is distinct from 'array'
        or least(skipped,rejected,duplicates)<0 or num_nulls(skipped,rejected,duplicates)>0
        or jsonb_array_length(observations)+jsonb_array_length(previews)+skipped+rejected+duplicates>100 then
        raise invalid_parameter_value using message='Invalid job alert receipt';
    end if;
    select s.* into source from app.discovery_sources s
    where s.user_id=lease.user_id and s.id::text=lease.payload->>'source_id' and s.enabled
        and s.version::text=lease.payload->>'source_revision' and s.module='jobs'
        and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()) for share;
    if not found then return false; end if;
    if exists(select from app.discovery_runs r where r.user_id=source.user_id and r.source_id=source.id and r.run_key=run_key_value) then
        return app.finish_job(lease.id,lease.lease_token,null,null);
    end if;
    insert into app.job_alert_previews(user_id,source_id,item_key,employer,title,link,received_at,purge_at)
    select source.user_id,source.id,p.item_key,p.employer,p.title,p.link,delivery_at,delivery_at+interval '7 days'
    from jsonb_to_recordset(previews) p(item_key text,employer text,title text,link text)
    where not exists(select from app.listing_sources s where s.user_id=source.user_id
        and s.adapter_id=source.adapter_id and s.external_key='id:'||p.item_key and s.is_current)
    on conflict (user_id,source_id,item_key) do update
    set employer=excluded.employer,title=excluded.title,link=excluded.link,
        received_at=excluded.received_at,purge_at=excluded.purge_at
    where app.job_alert_previews.received_at<excluded.received_at;

    select active_cv_version_id into cv_id from app.profiles where user_id=source.user_id;
    for item in select * from jsonb_to_recordset(observations) o(
        external_key text,listing_url text,company text,title text,description text,location text,
        company_normalized text,role_normalized text,portal_url text,content_hash text
    ) order by external_key
    loop
        if item.external_key !~ '^id:[a-f0-9]{64}$' then raise invalid_parameter_value using message='Invalid job alert identity'; end if;
        perform pg_advisory_xact_lock(hashtextextended(concat(
            'discovery-source:',source.user_id,':',source.adapter_id,':',item.external_key),0));
        select s.* into previous_source from app.listing_sources s where s.user_id=source.user_id
            and s.adapter_id=source.adapter_id and s.external_key=item.external_key and s.is_current;
        delete from app.job_alert_previews p where p.user_id=source.user_id and p.source_id=source.id
            and p.item_key=substring(item.external_key from 4) and p.received_at<=delivery_at;
        if previous_source.id is not null and previous_source.content_sha256=decode(item.content_hash,'hex') then
            duplicates := duplicates+1;
            continue;
        end if;
        if previous_source.id is not null and previous_source.last_seen_at>delivery_at then
            duplicates := duplicates+1;
            continue;
        end if;
        insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
        values(source.user_id,item.company_normalized,item.role_normalized,item.company,item.title,delivery_at,delivery_at)
        on conflict (user_id,company_normalized,role_normalized) do update
        set last_seen_at=greatest(app.opportunities.last_seen_at,excluded.last_seen_at)
        returning id into opportunity;
        if previous_source.id is not null and previous_source.opportunity_id<>opportunity then
            update app.listing_sources set is_current=false where id=previous_source.id;
            update app.opportunities set requires_distinct_vacancy_review=true where id=opportunity;
        end if;
        insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,listing_url,company,title,
            description,location,application_method,portal_url,instructions,
            content_sha256,first_seen_at,last_seen_at,availability,is_current)
        values(source.user_id,opportunity,source.platform,source.adapter_id,item.external_key,item.listing_url,item.company,item.title,
            item.description,item.location,
            case when item.portal_url is not null then 'external_portal' end,item.portal_url,'{}',
            decode(item.content_hash,'hex'),delivery_at,delivery_at,'unknown',true)
        on conflict (user_id,adapter_id,external_key,opportunity_id) do update
        set description=excluded.description,location=excluded.location,portal_url=excluded.portal_url,
            application_method=excluded.application_method,last_seen_at=excluded.last_seen_at,
            content_sha256=excluded.content_sha256,is_current=true
        returning id into observation_id;
        accepted := accepted+1;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values(source.user_id,'evaluate',concat('job-alert:',observation_id,':',item.content_hash,':',coalesce(cv_id::text,'none')),
            jsonb_build_object('opportunity_id',opportunity,'source_id',observation_id,'cv_version_id',cv_id),statement_timestamp(),5)
        on conflict (user_id,kind,dedupe_key) do nothing;
    end loop;

    insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,finished_at,delivered_at,
        accepted_count,duplicate_count,incomplete_count,rejected_count,reason)
    values(source.user_id,source.id,source.version,run_key_value,
        case when skipped+rejected+jsonb_array_length(previews)>0 then 'partial' else 'completed' end,
        statement_timestamp(),delivery_at,accepted,duplicates,skipped+jsonb_array_length(previews),rejected,
        case when skipped+jsonb_array_length(previews)>0 then 'insufficient_alert' end);
    if not app.finish_job(lease.id,lease.lease_token,null,null) then
        raise serialization_failure using message='Alert receipt lost its lease';
    end if;
    return true;
end;
$$;

create function app.purge_expired_job_alert_previews()
returns void language sql security definer set search_path=pg_catalog
as $$
    delete from app.job_alert_previews where id in (
        select id from app.job_alert_previews where user_id=app.current_workspace() and purge_at<=statement_timestamp()
        order by purge_at,id limit 100
    )
$$;

alter function app.commit_job_alert_receipt(timestamptz,jsonb,jsonb,integer,integer,integer) owner to ojt_alert_executor;
alter function app.purge_expired_job_alert_previews() owner to ojt_alert_executor;
revoke execute on function app.commit_job_alert_receipt(timestamptz,jsonb,jsonb,integer,integer,integer),
    app.purge_expired_job_alert_previews() from public;
grant execute on function app.commit_job_alert_receipt(timestamptz,jsonb,jsonb,integer,integer,integer),
    app.purge_expired_job_alert_previews() to ojt_alert_intake;
revoke create on schema app from ojt_alert_executor;
revoke ojt_alert_executor from current_user;
commit;
