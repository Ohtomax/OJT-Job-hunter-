begin;

alter table app.opportunities add column requires_distinct_vacancy_review boolean not null default false;
alter table app.listing_sources add column is_current boolean not null default true;
alter table app.listing_sources drop constraint listing_sources_user_id_adapter_id_external_key_key;
alter table app.listing_sources add constraint listing_sources_role_identity_unique
    unique (user_id, adapter_id, external_key, opportunity_id);
create unique index listing_sources_current_identity_idx
    on app.listing_sources (user_id, adapter_id, external_key) where is_current;

create role ojt_discovery_executor nologin;
grant ojt_discovery_executor to current_user with admin option;
grant usage, create on schema app to ojt_discovery_executor;
grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz), app.discovery_cursor_in_scope(uuid, bigint, text)
    to ojt_discovery_executor;
grant select (user_id,id,enabled,version), update (enabled) on app.rules to ojt_discovery_executor;
grant select (user_id,active_cv_version_id) on app.profiles to ojt_discovery_executor;
grant select, insert on app.jobs to ojt_discovery_executor;
grant select, insert, update on app.opportunities, app.listing_sources, app.discovery_cursors to ojt_discovery_executor;

create policy discover_enabled_rule_schedule on app.rules for select to ojt_discovery_executor using (enabled);
create policy discover_rule_lock on app.rules for update to ojt_discovery_executor
    using (user_id = (select app.worker_subject(array['discover'])))
    with check (user_id = (select app.worker_subject(array['discover'])));
create policy discover_profile_read on app.profiles for select to ojt_discovery_executor
    using (user_id = (select app.worker_subject(array['discover'])));
create policy discover_job_schedule_read on app.jobs for select to ojt_discovery_executor
    using (kind = 'discover' or (kind = 'evaluate' and user_id = (select app.worker_subject(array['discover']))));
create policy discover_job_schedule_write on app.jobs for insert to ojt_discovery_executor
    with check (kind = 'discover' or (kind = 'evaluate' and user_id = (select app.worker_subject(array['discover']))));
create policy discover_opportunity_write on app.opportunities to ojt_discovery_executor
    using (user_id = (select app.worker_subject(array['discover'])))
    with check (user_id = (select app.worker_subject(array['discover'])));
create policy discover_source_write on app.listing_sources to ojt_discovery_executor
    using (user_id = (select app.worker_subject(array['discover'])))
    with check (user_id = (select app.worker_subject(array['discover'])));
create policy discover_checkpoint_write on app.discovery_cursors to ojt_discovery_executor
    using (user_id = (select app.worker_subject(array['discover']))
        and app.discovery_cursor_in_scope(rule_id, rule_version, adapter_id))
    with check (user_id = (select app.worker_subject(array['discover']))
        and app.discovery_cursor_in_scope(rule_id, rule_version, adapter_id));

create function app.schedule_discovery(adapters text[])
returns integer
language sql security definer
set search_path = pg_catalog
as $$
    with tick as (
        select floor(extract(epoch from statement_timestamp())/3600)::bigint as cycle
    ), candidates as (
        select r.user_id, r.id, r.version, t.cycle, a.adapter,
            concat(r.id, ':', r.version, ':', a.adapter, ':', t.cycle, ':0') as work_key
        from app.rules r cross join tick t cross join unnest(adapters) as a(adapter)
        where r.enabled and cardinality(adapters) between 1 and 20 and a.adapter ~ '^[a-z0-9_-]{1,50}$'
    ), pending as (
        select c.* from candidates c where not exists (
            select from app.jobs j where j.user_id=c.user_id and j.kind='discover' and j.dedupe_key=c.work_key
        )
        order by c.user_id,c.id,c.adapter limit 250
    ), scheduled as (
        insert into app.jobs (user_id,kind,dedupe_key,payload,available_at,max_attempts)
        select p.user_id,'discover',p.work_key,jsonb_build_object(
            'rule_id',p.id,'rule_version',p.version,'adapter_id',p.adapter,'cycle',p.cycle,'page',0
        ),statement_timestamp(),5 from pending p
        on conflict (user_id,kind,dedupe_key) do nothing returning id
    )
    select count(*)::integer from scheduled;
$$;

create function app.apply_discovery_page(search_hash bytea, expected_cursor_version bigint, next_cursor text, observations jsonb)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    leased_rule uuid := (lease.payload->>'rule_id')::uuid;
    leased_version bigint := (lease.payload->>'rule_version')::bigint;
    adapter text := lease.payload->>'adapter_id';
    next_page integer := (lease.payload->>'page')::integer + 1;
    cycle bigint := (lease.payload->>'cycle')::bigint;
    checkpoint_version bigint;
    active_cv uuid;
    row_data record;
    old_source app.listing_sources;
    current_opportunity uuid;
    current_source uuid;
    identity_changed boolean;
begin
    if lease.id is null or lease.kind <> 'discover' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if octet_length(search_hash) <> 32 or jsonb_array_length(observations) > 100 or length(next_cursor) > 4096 then
        raise invalid_parameter_value using message = 'Invalid discovery page';
    end if;
    perform 1 from app.rules r
    where r.user_id=lease.user_id and r.id=leased_rule and r.version=leased_version and r.enabled for share;
    if not found then return app.finish_job(lease.id, lease.lease_token, null, null); end if;
    perform pg_advisory_xact_lock(hashtextextended(
        concat('discovery-cursor:', lease.user_id, ':', leased_rule, ':', leased_version, ':', adapter, ':', encode(search_hash,'hex')), 0
    ));
    select c.version into checkpoint_version from app.discovery_cursors c
    where c.user_id=lease.user_id and c.rule_id=leased_rule and c.rule_version=leased_version
        and c.adapter_id=adapter and c.query_digest=search_hash;
    if checkpoint_version is distinct from expected_cursor_version then
        return app.finish_job(lease.id, lease.lease_token, null, null);
    end if;
    select p.active_cv_version_id into active_cv from app.profiles p where p.user_id=lease.user_id;

    for row_data in
        select * from jsonb_to_recordset(observations) as value(
            platform text, external_key text, listing_url text, company text, title text, description text,
            company_normalized text, role_normalized text, location text, work_mode text,
            application_method text, recruiter_email text, portal_url text, subject_template text,
            cover_letter_required boolean, instructions jsonb, content_hash text,
            posted_at timestamptz, expires_at timestamptz, availability text
        ) order by value.external_key
    loop
        perform pg_advisory_xact_lock(hashtextextended(concat('discovery-source:',lease.user_id,':',adapter,':',row_data.external_key), 0));
        select s.* into old_source from app.listing_sources s where s.user_id=lease.user_id
            and s.adapter_id=adapter and s.external_key=row_data.external_key and s.is_current;

        insert into app.opportunities as o (
            user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at
        ) values (lease.user_id,row_data.company_normalized,row_data.role_normalized,
            row_data.company,row_data.title,statement_timestamp(),statement_timestamp())
        on conflict (user_id,company_normalized,role_normalized) do update
        set last_seen_at=greatest(o.last_seen_at,excluded.last_seen_at)
        returning id into current_opportunity;

        identity_changed := old_source.id is not null and old_source.opportunity_id <> current_opportunity;
        if identity_changed then
            update app.listing_sources set is_current=false where id=old_source.id;
            update app.opportunities set requires_distinct_vacancy_review=true where id=current_opportunity;
        end if;

        insert into app.listing_sources as s (
            user_id,opportunity_id,platform,adapter_id,external_key,listing_url,company,title,description,
            location,work_mode,application_method,recruiter_email,portal_url,subject_template,cover_letter_required,
            instructions,content_sha256,posted_at,expires_at,first_seen_at,last_seen_at,availability,is_current
        ) values (
            lease.user_id,current_opportunity,row_data.platform,adapter,row_data.external_key,row_data.listing_url,
            row_data.company,row_data.title,row_data.description,row_data.location,row_data.work_mode,
            row_data.application_method,row_data.recruiter_email,row_data.portal_url,row_data.subject_template,
            row_data.cover_letter_required,row_data.instructions,decode(row_data.content_hash,'hex'),
            row_data.posted_at,row_data.expires_at,statement_timestamp(),statement_timestamp(),row_data.availability,true
        ) on conflict (user_id,adapter_id,external_key,opportunity_id) do update
        set listing_url=excluded.listing_url,company=excluded.company,title=excluded.title,description=excluded.description,
            location=excluded.location,work_mode=excluded.work_mode,application_method=excluded.application_method,
            recruiter_email=excluded.recruiter_email,portal_url=excluded.portal_url,subject_template=excluded.subject_template,
            cover_letter_required=excluded.cover_letter_required,instructions=excluded.instructions,
            content_sha256=excluded.content_sha256,posted_at=excluded.posted_at,expires_at=excluded.expires_at,
            last_seen_at=greatest(s.last_seen_at,excluded.last_seen_at),availability=excluded.availability,is_current=true
        returning id into current_source;

        insert into app.jobs (user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values (lease.user_id,'evaluate',concat(current_source,':',row_data.content_hash,':',leased_rule,':',leased_version,
            ':',coalesce(active_cv::text,'none')),jsonb_build_object('opportunity_id',current_opportunity,
            'source_id',current_source,'rule_id',leased_rule,'rule_version',leased_version,'cv_version_id',active_cv,
            'source_hash',row_data.content_hash),statement_timestamp(),5)
        on conflict (user_id,kind,dedupe_key) do nothing;
    end loop;

    insert into app.discovery_cursors (
        user_id,rule_id,rule_version,adapter_id,query_digest,cursor_value,last_success_at
    ) values (lease.user_id,leased_rule,leased_version,adapter,search_hash,next_cursor,clock_timestamp())
    on conflict (user_id,rule_id,rule_version,adapter_id,query_digest) do update
    set cursor_value=excluded.cursor_value,last_success_at=excluded.last_success_at,last_error_code=null;

    if next_cursor is not null and next_page < 50 then
        insert into app.jobs (user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values (lease.user_id,'discover',concat(leased_rule,':',leased_version,':',adapter,':',cycle,':',next_page),
            lease.payload || jsonb_build_object('page',next_page),statement_timestamp(),5)
        on conflict (user_id,kind,dedupe_key) do nothing;
    end if;
    if not app.finish_job(lease.id, lease.lease_token, null, null) then
        raise invalid_parameter_value using message = 'Discovery lease changed';
    end if;
    return true;
end;
$$;

grant ojt_queue_executor to current_user with admin option;
grant create on schema app to ojt_queue_executor;

create function app.defer_discovery_budget(retry_seconds integer)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with pending as (
        update app.jobs j
        set state='pending', available_at=clock_timestamp()+make_interval(secs => retry_seconds),
            attempts=j.attempts-1, lease_token=null, lease_until=null,last_error_code='provider_budget'
        from app.attached_job() lease
        where lease.kind='discover' and j.id=lease.id and j.lease_token=lease.lease_token
            and j.lease_until>clock_timestamp() and retry_seconds between 1 and 300
        returning j.id
    )
    select exists (select from pending);
$$;

alter function app.defer_discovery_budget(integer) owner to ojt_queue_executor;
revoke execute on function app.defer_discovery_budget(integer) from public;
grant execute on function app.defer_discovery_budget(integer) to ojt_discovery;
revoke create on schema app from ojt_queue_executor;
revoke ojt_queue_executor from current_user;

alter function app.schedule_discovery(text[]) owner to ojt_discovery_executor;
alter function app.apply_discovery_page(bytea, bigint, text, jsonb) owner to ojt_discovery_executor;
revoke execute on function app.schedule_discovery(text[]), app.apply_discovery_page(bytea, bigint, text, jsonb) from public;
grant execute on function app.schedule_discovery(text[]), app.apply_discovery_page(bytea, bigint, text, jsonb) to ojt_discovery;
revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;

commit;
