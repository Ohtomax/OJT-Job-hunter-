begin;

create role ojt_profile_executor nologin;
grant ojt_profile_executor to current_user with admin option;
grant usage, create on schema app to ojt_profile_executor;
grant execute on function app.candidate_subject() to ojt_profile_executor;
grant select (user_id, full_name, time_zone, daily_email_cap, version) on app.profiles to ojt_profile_executor;
grant insert (user_id), update (full_name, time_zone, daily_email_cap, version) on app.profiles to ojt_profile_executor;

create policy profile_executor_owned on app.profiles to ojt_profile_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));

create function app.provision_profile()
returns void
language sql security definer
set search_path = pg_catalog
as $$
    insert into app.profiles (user_id)
        select app.candidate_subject() where app.candidate_subject() is not null
        on conflict (user_id) do nothing;
$$;

create function app.patch_profile(
    expected_version bigint, next_full_name text, next_time_zone text, next_daily_cap smallint
)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
begin
    if next_time_zone is not null and not exists (
        select from pg_catalog.pg_timezone_names where name = next_time_zone
    ) then
        raise invalid_parameter_value using message = 'Invalid time zone';
    end if;

    update app.profiles
    set full_name = coalesce(next_full_name, full_name),
        time_zone = coalesce(next_time_zone, time_zone),
        daily_email_cap = coalesce(next_daily_cap, daily_email_cap),
        version = version + 1
    where user_id = app.candidate_subject() and version = expected_version;
    return found;
end;
$$;

alter function app.provision_profile() owner to ojt_profile_executor;
alter function app.patch_profile(bigint, text, text, smallint) owner to ojt_profile_executor;
grant execute on function app.provision_profile(), app.patch_profile(bigint, text, text, smallint) to ojt_api;
revoke execute on function app.provision_profile(), app.patch_profile(bigint, text, text, smallint) from public;
revoke create on schema app from ojt_profile_executor;
revoke ojt_profile_executor from current_user;

commit;
