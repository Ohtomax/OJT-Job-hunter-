begin;

-- These four registered readers share posting identity but never application authority.
create function app.discovery_board(adapter text) returns boolean
language sql immutable set search_path=pg_catalog as $$
    select adapter in ('linkedin_web_ph','jobstreet_web_ph','linkedin_mail_ph','jobstreet_mail_ph')
$$;
revoke execute on function app.discovery_board(text) from public;
grant execute on function app.discovery_board(text) to ojt_qualification_executor,ojt_discovery_executor,ojt_discovery;

-- Independently fence older evaluation workers and mixed-source opportunities.
grant select(adapter_id) on app.listing_sources to ojt_qualification_executor;
create policy qualification_excludes_board_opportunities on app.applications as restrictive
    for insert to ojt_qualification_executor with check (not exists (
        select from app.listing_sources l where l.user_id=applications.user_id
            and l.opportunity_id=applications.opportunity_id and app.discovery_board(l.adapter_id)));

alter table app.listing_sources
    add column board_revision bigint,
    add column last_verified_at timestamptz,
    add column employment_type text check (employment_type in ('part_time','full_time','mixed')),
    add column salary text,
    add column experience text;
grant select(board_revision,last_verified_at,employment_type,salary,experience,posted_at) on app.listing_sources to ojt_api;
create index listing_sources_board_url_idx on app.listing_sources(user_id,listing_url,adapter_id);
alter table app.job_alert_previews add column duplicate_count integer not null default 0 check (duplicate_count>=0);
create index job_preview_link_idx on app.job_alert_previews(user_id,link);

create table app.discovery_job_matches (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null,
    listing_id uuid not null,
    listing_url text not null check (listing_url ~ '^https://(www\.linkedin\.com/jobs/view|ph\.jobstreet\.com/job)/[1-9][0-9]{0,18}$'),
    cv_version_id uuid,
    rule_id uuid,
    rule_version bigint,
    score smallint check (score between 0 and 100),
    status text not null default 'incomplete' check (status in ('qualified','incomplete','excluded','expired','below_threshold','provisional')),
    reason text not null default 'awaiting_evaluation' check (reason ~ '^[a-z_]{1,80}$'),
    evidence jsonb not null default '{}' check (jsonb_typeof(evidence)='object'),
    digest text not null check (digest ~ '^[0-9a-f]{64}$'),
    rules_digest text,
    first_seen_at timestamptz not null,
    last_seen_at timestamptz not null,
    notice_at timestamptz,
    read_at timestamptz,
    duplicate_count integer not null default 0 check (duplicate_count>=0),
    unique(user_id,id),
    unique(user_id,listing_url),
    foreign key(user_id,listing_id) references app.listing_sources(user_id,id) on delete cascade,
    foreign key(user_id,rule_id) references app.rules(user_id,id),
    foreign key(user_id,cv_version_id) references app.cv_versions(user_id,id),
    check (status<>'qualified' or (num_nulls(score,rule_id,rule_version,cv_version_id,notice_at)=0 and score>=70)),
    check (read_at is null or (notice_at is not null and read_at>=notice_at))
);
create index discovery_matches_rank_idx on app.discovery_job_matches(user_id,status,score desc,id);
create index discovery_matches_notice_idx on app.discovery_job_matches(user_id,notice_at desc,id) where notice_at is not null;
create index discovery_matches_listing_idx on app.discovery_job_matches(user_id,listing_id);
alter table app.discovery_job_matches enable row level security;
alter table app.discovery_job_matches force row level security;
grant select,update(read_at) on app.discovery_job_matches to ojt_api;
create policy discovery_match_owner on app.discovery_job_matches for select to ojt_api
    using (user_id=(select app.candidate_subject()));
create policy discovery_notice_read on app.discovery_job_matches for update to ojt_api
    using (user_id=(select app.candidate_subject()) and notice_at is not null)
    with check (user_id=(select app.candidate_subject()) and read_at is not null and read_at<=clock_timestamp());
grant select,insert,update on app.discovery_job_matches to ojt_discovery_executor;
create policy discovery_match_writer on app.discovery_job_matches to ojt_discovery_executor
    using (user_id=(select app.current_workspace())) with check (user_id=(select app.current_workspace()));
grant select(user_id,listing_id) on app.discovery_job_matches to ojt_discovery;
create policy discovery_match_lease on app.discovery_job_matches for select to ojt_discovery
    using (user_id=(select app.worker_subject(array['evaluate'])));

-- Previously retained listings are visible with no new verification claim.
insert into app.discovery_job_matches(user_id,listing_id,listing_url,digest,first_seen_at,last_seen_at,reason)
select distinct on (l.user_id,l.listing_url) l.user_id,l.id,l.listing_url,encode(l.content_sha256,'hex'),
    min(l.first_seen_at) over w,max(l.last_seen_at) over w,'source_revision_changed'
from app.listing_sources l join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
where l.is_current and not s.simulated and app.discovery_board(l.adapter_id) and l.platform=s.platform
    and ((l.platform='linkedin' and l.listing_url ~ '^https://www\.linkedin\.com/jobs/view/[1-9][0-9]{0,18}$')
      or (l.platform='jobstreet' and l.listing_url ~ '^https://ph\.jobstreet\.com/job/[1-9][0-9]{0,18}$'))
window w as (partition by l.user_id,l.listing_url)
order by l.user_id,l.listing_url,(s.method='browser') desc,l.last_seen_at desc,l.id;

grant ojt_discovery_executor,ojt_alert_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor,ojt_alert_executor;
grant select(min_match_score) on app.rules to ojt_discovery_executor;
grant select(version) on app.profiles to ojt_discovery_executor;
grant select on app.job_alert_previews to ojt_discovery_executor;
create policy board_preview_merge on app.job_alert_previews to ojt_discovery_executor
    using (user_id=(select app.current_workspace()));
create policy board_recheck_jobs on app.jobs for select to ojt_discovery_executor
    using (user_id=(select app.current_workspace()) and kind='evaluate');

-- No extra page requests. Only derive fields explicitly present in permitted text.
create function app.stamp_board_listing() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare
    board app.discovery_sources;
    facts text := new.title || ' ' || new.description;
    part boolean := facts ~* '\mpart[ -]?time\M';
    full_job boolean := facts ~* '\mfull[ -]?time\M';
begin
    if not app.discovery_board(new.adapter_id) or not new.is_current then return new; end if;
    select * into board from app.discovery_sources where user_id=new.user_id and adapter_id=new.adapter_id
        and module='jobs' and not simulated and platform=new.platform;
    if not found or new.listing_url is null or not (
        (new.platform='linkedin' and new.listing_url ~ '^https://www\.linkedin\.com/jobs/view/[1-9][0-9]{0,18}$')
        or (new.platform='jobstreet' and new.listing_url ~ '^https://ph\.jobstreet\.com/job/[1-9][0-9]{0,18}$'))
        or new.recruiter_email is not null then
        raise invalid_parameter_value using message='Invalid board observation';
    end if;
    new.board_revision := board.version;
    if board.method='alert' then new.availability := 'unknown'; end if;
    new.last_verified_at := case when board.method='browser' and new.availability='open' then new.last_seen_at end;
    new.employment_type := case when part and full_job then 'mixed' when part then 'part_time' when full_job then 'full_time' end;
    new.salary := substring(facts from '(?i)(?:(?:PHP|USD|EUR|AUD|₱|\$)\s*[0-9][0-9,.]{0,10}\s*(?:-|–|to)\s*(?:PHP|USD|EUR|AUD|₱|\$)?\s*[0-9][0-9,.]{0,10}\s*(?:/|per )\s*(?:hour|month|year|week|day))');
    new.experience := substring(facts from '(?i)\m[0-9]{1,2}\+? years? (?:of )?(?:relevant |professional )?experience\M');
    return new;
end;
$$;
create trigger board_listing_stamp before insert or update of last_seen_at,content_sha256 on app.listing_sources
    for each row execute function app.stamp_board_listing();

-- An upsert serializes concurrent deliveries per canonical URL. Keep both methods'
-- observations. An alert cannot replace a direct verification or reopen a closure.
create function app.merge_board_listing() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare
    preview app.job_alert_previews;
    replace_source boolean;
    existing app.discovery_job_matches;
begin
    if not app.discovery_board(new.adapter_id) or not new.is_current then return new; end if;
    perform pg_advisory_xact_lock(hashtextextended(new.user_id::text||new.listing_url,0));
    select * into preview from app.job_alert_previews
        where user_id=new.user_id and link=new.listing_url and purge_at>statement_timestamp();
    insert into app.discovery_job_matches(user_id,listing_id,listing_url,digest,first_seen_at,last_seen_at,duplicate_count)
    values (new.user_id,new.id,new.listing_url,encode(new.content_sha256,'hex'),
        least(preview.created_at,preview.received_at,new.first_seen_at),greatest(preview.received_at,new.last_seen_at),
        coalesce(preview.duplicate_count,0))
    on conflict(user_id,listing_url) do nothing;
    if found then return new; end if;
    select * into existing from app.discovery_job_matches where user_id=new.user_id and listing_url=new.listing_url for update;
    replace_source := new.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') or not exists (
        select from app.listing_sources l where l.user_id=new.user_id and l.id=existing.listing_id
            and l.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and l.board_revision is not null);
    update app.discovery_job_matches set
        first_seen_at=least(first_seen_at,new.first_seen_at),last_seen_at=greatest(last_seen_at,new.last_seen_at),
        duplicate_count=duplicate_count+case when not replace_source or (tg_op='UPDATE' and old.content_sha256=new.content_sha256) then 1 else 0 end
    where id=existing.id;
    if replace_source and (existing.listing_id<>new.id or old.content_sha256 is distinct from new.content_sha256
        or old.board_revision is distinct from new.board_revision or old.is_current is distinct from new.is_current) then
        update app.discovery_job_matches set listing_id=new.id,reason='awaiting_evaluation',status='incomplete',
            evidence='{}',score=null,digest=encode(new.content_sha256,'hex'),rules_digest=null
        where id=existing.id;
    end if;
    return new;
end;
$$;
create trigger board_listing_merge after insert or update of last_seen_at,content_sha256 on app.listing_sources
    for each row execute function app.merge_board_listing();

create function app.track_board_preview() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
    if not exists(select from app.discovery_sources s where s.user_id=new.user_id and s.id=new.source_id
        and app.discovery_board(s.adapter_id) and not s.simulated) then return new; end if;
    if tg_op='INSERT' then
        perform pg_advisory_xact_lock(hashtextextended(new.user_id::text||new.link,0));
        update app.discovery_job_matches set duplicate_count=duplicate_count+1,
            last_seen_at=greatest(last_seen_at,new.received_at),first_seen_at=least(first_seen_at,new.received_at)
        where user_id=new.user_id and listing_url=new.link;
    else
        new.duplicate_count := old.duplicate_count + 1;
    end if;
    return new;
end;
$$;
create trigger board_preview_track before insert or update of received_at on app.job_alert_previews
    for each row execute function app.track_board_preview();

alter function app.stamp_board_listing() owner to ojt_discovery_executor;
alter function app.merge_board_listing() owner to ojt_discovery_executor;
alter function app.track_board_preview() owner to ojt_discovery_executor;
revoke execute on function app.stamp_board_listing(), app.merge_board_listing(), app.track_board_preview() from public;

-- Keep the view usable by both the owner API and the scheduled local recheck.
create view app.discovery_job_decisions with (security_invoker=true) as
with current_rules as (
    select user_id,md5(string_agg(id::text||':'||version::text,',' order by id)) as fingerprint
    from app.rules where enabled group by user_id
), guarded as (
    select m.*,case
        when l.availability='closed' or l.expires_at<=statement_timestamp() then 'closed_or_expired'
        when not l.is_current or l.listing_url<>m.listing_url then 'stale_evidence'
        when not s.enabled or s.simulated or s.reviewed_at>statement_timestamp()
            or s.expires_at<=statement_timestamp() then 'source_disabled'
        when l.board_revision is distinct from s.version then 'source_revision_changed'
        when l.last_seen_at<=statement_timestamp()-interval '24 hours'
            or (m.status='qualified' and (s.method<>'browser' or l.availability<>'open'
                or l.last_verified_at is null or l.last_verified_at<=statement_timestamp()-interval '24 hours')) then 'stale_evidence'
        when m.reason='awaiting_evaluation' then m.reason
        when m.cv_version_id is distinct from p.active_cv_version_id then 'cv_changed'
        when m.rules_digest is distinct from r.fingerprint then 'rule_changed'
        when m.evidence->>'policy_version' is distinct from 'ph-remote-part-time-web-v1' then 'policy_changed'
    end as invalid_reason
    from app.discovery_job_matches m
    join app.listing_sources l on l.user_id=m.user_id and l.id=m.listing_id
    join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id and s.platform=l.platform
    join app.profiles p on p.user_id=m.user_id
    left join current_rules r on r.user_id=m.user_id
)
select g.*,case when invalid_reason='closed_or_expired' then 'expired' when invalid_reason is not null then 'incomplete'
    else g.status end as effective_status,coalesce(invalid_reason,g.reason) as effective_reason,
    invalid_reason is null and status='qualified' as eligible
from guarded g;
grant select on app.discovery_job_decisions to ojt_api,ojt_discovery_executor;

grant execute on function app.attached_job(),app.lock_job(uuid,uuid) to ojt_discovery_executor;
create function app.record_discovery_job_decision(listing uuid, expected_version bigint, cv uuid, decision jsonb)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare
    lease app.jobs := app.attached_job();
    src app.listing_sources;
    fingerprint text;
    selected uuid := (decision->>'rule_id')::uuid;
    revision bigint := (decision->>'rule_version')::bigint;
    status_value text := decision->>'status';
    value smallint := (decision->>'score')::smallint;
    material text;
begin
    if lease.id is null or lease.kind<>'evaluate' or lease.user_id is distinct from app.current_workspace()
        or not app.lock_job(lease.id,lease.lease_token) then return; end if;
    if exists (select from app.automation_settings where user_id=lease.user_id and discovery_paused) then return; end if;
    select l.* into src from app.listing_sources l
        join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
    where l.user_id=lease.user_id and l.id=listing and l.id::text=lease.payload->>'source_id'
        and l.version=expected_version and l.is_current
        and l.opportunity_id=(lease.payload->>'opportunity_id')::uuid and app.discovery_board(l.adapter_id)
        and s.enabled and not s.simulated and s.version=l.board_revision and s.reviewed_at<=statement_timestamp()
        and (s.expires_at is null or s.expires_at>clock_timestamp())
        and l.last_seen_at>clock_timestamp()-interval '24 hours';
    if not found or not exists (select from app.profiles where user_id=lease.user_id and active_cv_version_id is not distinct from cv)
        then return; end if;
    if selected is not null and not exists(select from app.rules where user_id=lease.user_id and id=selected
        and version=revision and enabled and (status_value<>'qualified' or min_match_score<=value)) then return; end if;
    if status_value='qualified' and (src.availability<>'open' or src.last_verified_at is null
        or src.last_verified_at<=clock_timestamp()-interval '24 hours' or src.expires_at<=clock_timestamp()) then return; end if;
    select md5(string_agg(id::text||':'||version::text,',' order by id)) into fingerprint
        from app.rules where user_id=lease.user_id and enabled;
    material := encode(sha256(convert_to(jsonb_build_array(encode(src.content_sha256,'hex'),src.adapter_id,
        src.board_revision,cv,selected,revision,decision->'evidence'->>'policy_version')::text,'UTF8')),'hex');
    update app.discovery_job_matches set cv_version_id=cv,rule_id=selected,rule_version=revision,
        status=status_value,score=value,reason=decision->>'reason',evidence=decision->'evidence',
        digest=material,rules_digest=fingerprint,
        notice_at=case when status_value='qualified' then coalesce(notice_at,statement_timestamp()) else notice_at end
    where user_id=lease.user_id and listing_id=listing;
end;
$$;
alter function app.record_discovery_job_decision(uuid,bigint,uuid,jsonb) owner to ojt_discovery_executor;
revoke execute on function app.record_discovery_job_decision(uuid,bigint,uuid,jsonb) from public;
grant execute on function app.record_discovery_job_decision(uuid,bigint,uuid,jsonb) to ojt_discovery;

-- Keep the existing CV trigger and periodic scheduler. A change to any enabled
-- rule, CV, content or policy can require work even if the anchor rule is unchanged.
create or replace function app.schedule_discovered_cv_recheck()
returns integer
language sql security definer set search_path = pg_catalog
as $$
    with owned as (
        select p.user_id,p.active_cv_version_id from app.profiles p
        where p.user_id=app.current_workspace() and p.active_cv_version_id is not null
            and exists(select from app.rules r where r.user_id=p.user_id and r.enabled)
    ), relevant as (
        select p.user_id,p.active_cv_version_id,s.opportunity_id,min(s.id::text)::uuid as source_id
        from owned p join app.listing_sources s on s.user_id=p.user_id
        join app.discovery_sources c on c.user_id=s.user_id and c.adapter_id=s.adapter_id
        where not app.discovery_board(s.adapter_id) and s.is_current and s.availability<>'closed' and (s.expires_at is null or s.expires_at>statement_timestamp())
            and not exists(select from app.applications a where a.user_id=s.user_id and a.opportunity_id=s.opportunity_id)
            and not exists(select from app.jobs j where j.user_id=s.user_id and j.kind='evaluate'
                and j.dedupe_key=concat('cv-recheck:',p.active_cv_version_id,':',s.opportunity_id))
        group by p.user_id,p.active_cv_version_id,s.opportunity_id
        order by s.opportunity_id limit 100
    ), board as (
        select d.user_id,s.opportunity_id,s.id as source_id,p.active_cv_version_id,
            concat('cv-recheck:board:',s.id,':',s.version,':',p.version,':',p.active_cv_version_id,':',d.digest,':',
                (select md5(string_agg(id::text||':'||version::text,',' order by id)) from app.rules where enabled and user_id=d.user_id),
                ':ph-remote-part-time-web-v1') as job_key
        from app.discovery_job_decisions d join app.listing_sources s on s.id=d.listing_id and s.user_id=d.user_id
        join app.profiles p on p.user_id=d.user_id
        where d.user_id=app.current_workspace() and d.invalid_reason in ('cv_changed','rule_changed','policy_changed','awaiting_evaluation')
            and not exists (select from app.automation_settings where user_id=d.user_id and discovery_paused)
            and not exists (select from app.jobs j where j.user_id=d.user_id and j.kind='evaluate'
                and j.state in ('pending','running') and j.payload->>'source_id'=s.id::text)
        order by s.id limit 100
    ), queued as (
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        select v.user_id,'evaluate',concat('cv-recheck:',v.active_cv_version_id,':',v.opportunity_id),
            jsonb_build_object('opportunity_id',v.opportunity_id,'source_id',v.source_id,'cv_version_id',v.active_cv_version_id),
            statement_timestamp(),5 from relevant v
        union all
        select b.user_id,'evaluate',b.job_key,jsonb_build_object('opportunity_id',b.opportunity_id,'source_id',b.source_id,
            'cv_version_id',b.active_cv_version_id),statement_timestamp(),5 from board b
        on conflict (user_id,kind,dedupe_key) do nothing returning id
    ) select count(*)::integer from queued;
$$;

alter function app.schedule_discovered_cv_recheck() owner to ojt_discovery_executor;
create index board_pending_evaluation_idx on app.jobs(user_id,(payload->>'source_id'))
    where kind='evaluate' and state in ('pending','running');
create or replace function app.commit_job_alert_receipt(delivery_at timestamptz, observations jsonb, previews jsonb,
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
        external_key text,listing_url text,company text,title text,description text,location text,work_mode text,
        company_normalized text,role_normalized text,portal_url text,content_hash text
    ) order by external_key
    loop
        if item.external_key !~ '^id:[a-f0-9]{64}$' then raise invalid_parameter_value using message='Invalid job alert identity'; end if;
        perform pg_advisory_xact_lock(hashtextextended(concat(
            'discovery-source:',source.user_id,':',source.adapter_id,':',item.external_key),0));
        select s.* into previous_source from app.listing_sources s where s.user_id=source.user_id
            and s.adapter_id=source.adapter_id and s.external_key=item.external_key and s.is_current;
        delete from app.job_alert_previews p where source.simulated and p.user_id=source.user_id and p.source_id=source.id
            and p.item_key=substring(item.external_key from 4) and p.received_at<=delivery_at;
        if previous_source.id is not null and previous_source.content_sha256=decode(item.content_hash,'hex') then
            if source.adapter_id in ('linkedin_mail_ph','jobstreet_mail_ph') then
                update app.listing_sources set last_seen_at=greatest(last_seen_at,delivery_at) where id=previous_source.id;
            end if;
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
            description,location,work_mode,application_method,portal_url,instructions,
            content_sha256,first_seen_at,last_seen_at,availability,is_current)
        values(source.user_id,opportunity,source.platform,source.adapter_id,item.external_key,item.listing_url,item.company,item.title,
            item.description,item.location,item.work_mode,
            case when item.portal_url is not null then 'external_portal' end,item.portal_url,'{}',
            decode(item.content_hash,'hex'),delivery_at,delivery_at,'unknown',true)
        on conflict (user_id,adapter_id,external_key,opportunity_id) do update
        set description=excluded.description,location=excluded.location,work_mode=excluded.work_mode,portal_url=excluded.portal_url,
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

alter function app.commit_job_alert_receipt(timestamptz,jsonb,jsonb,integer,integer,integer) owner to ojt_alert_executor;
revoke create on schema app from ojt_discovery_executor,ojt_alert_executor;
revoke ojt_discovery_executor,ojt_alert_executor from current_user;
commit;
