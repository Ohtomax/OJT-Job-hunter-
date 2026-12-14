begin;

grant ojt_discovery_executor to current_user with admin option;
grant create on schema app to ojt_discovery_executor;
grant select (id, user_id, opportunity_id) on app.applications to ojt_discovery_executor;

create policy discovery_cv_recheck_profile on app.profiles for select to ojt_discovery_executor
    using (user_id=app.current_workspace());
create policy discovery_cv_recheck_sources on app.listing_sources for select to ojt_discovery_executor
    using (user_id=app.current_workspace());
create policy discovery_cv_recheck_applications on app.applications for select to ojt_discovery_executor
    using (user_id=app.current_workspace());
create policy discovery_cv_recheck_jobs on app.jobs for select to ojt_discovery_executor
    using (kind='evaluate' and dedupe_key like 'cv-recheck:%' and user_id=app.current_workspace());
create policy discovery_cv_enqueue_jobs on app.jobs for insert to ojt_discovery_executor
    with check (kind='evaluate' and dedupe_key like 'cv-recheck:%' and user_id=app.current_workspace());

create function app.schedule_discovered_cv_recheck()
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
        where s.is_current and s.availability<>'closed' and (s.expires_at is null or s.expires_at>statement_timestamp())
            and not exists(select from app.applications a where a.user_id=s.user_id and a.opportunity_id=s.opportunity_id)
            and not exists(select from app.jobs j where j.user_id=s.user_id and j.kind='evaluate'
                and j.dedupe_key=concat('cv-recheck:',p.active_cv_version_id,':',s.opportunity_id))
        group by p.user_id,p.active_cv_version_id,s.opportunity_id
        order by s.opportunity_id limit 100
    ), queued as (
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        select v.user_id,'evaluate',concat('cv-recheck:',v.active_cv_version_id,':',v.opportunity_id),
            jsonb_build_object('opportunity_id',v.opportunity_id,'source_id',v.source_id,'cv_version_id',v.active_cv_version_id),
            statement_timestamp(),5 from relevant v
        on conflict (user_id,kind,dedupe_key) do nothing returning id
    ) select count(*)::integer from queued;
$$;

create function app.recheck_jobs_on_cv_activation()
returns trigger
language plpgsql security definer set search_path = pg_catalog
as $$
begin
    if new.user_id=app.current_workspace() and new.active_cv_version_id is not null then
        perform app.schedule_discovered_cv_recheck();
    end if;
    return new;
end;
$$;

alter function app.schedule_discovered_cv_recheck() owner to ojt_discovery_executor;
alter function app.recheck_jobs_on_cv_activation() owner to ojt_discovery_executor;
create trigger profiles_recheck_jobs_on_cv_activation after update of active_cv_version_id on app.profiles
    for each row when (old.active_cv_version_id is distinct from new.active_cv_version_id)
    execute function app.recheck_jobs_on_cv_activation();
revoke execute on function app.schedule_discovered_cv_recheck(), app.recheck_jobs_on_cv_activation() from public;
grant execute on function app.schedule_discovered_cv_recheck() to ojt_discovery;
revoke create on schema app from ojt_discovery_executor;
revoke ojt_discovery_executor from current_user;

commit;
