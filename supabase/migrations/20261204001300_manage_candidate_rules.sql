begin;

create role ojt_rule_executor nologin;
grant ojt_rule_executor to current_user with admin option;
grant usage, create on schema app to ojt_rule_executor;
grant execute on function app.candidate_subject(), app.valid_rule_values(text[]) to ojt_rule_executor;
grant select, insert on app.rules to ojt_rule_executor;
grant update (name, enabled, mode, target_titles, required_keywords, excluded_keywords, locations, work_modes,
    min_match_score, daily_email_cap, version) on app.rules to ojt_rule_executor;
create policy execute_owned_rule on app.rules to ojt_rule_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));

create function app.create_candidate_rule(rule_id uuid, settings jsonb, create_digest bytea)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with inserted as (
        insert into app.rules (user_id, id, name, enabled, mode, target_titles, required_keywords,
            excluded_keywords, locations, work_modes, min_match_score, daily_email_cap, request_digest)
        select app.candidate_subject(), rule_id, r.name, r.enabled, r.mode, r.target_titles, r.required_keywords,
            r.excluded_keywords, r.locations, r.work_modes, r.min_match_score, r.daily_email_cap, create_digest
        from jsonb_to_record(settings) as r(name text, enabled boolean, mode text, target_titles text[],
            required_keywords text[], excluded_keywords text[], locations text[], work_modes text[],
            min_match_score smallint, daily_email_cap smallint)
        on conflict (user_id, id) do nothing returning id
    )
    select exists (select from inserted);
$$;

create function app.patch_candidate_rule(rule_id uuid, expected_version bigint, settings jsonb)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with updated as (
        update app.rules x
        set name=r.name, enabled=r.enabled, mode=r.mode, target_titles=r.target_titles,
            required_keywords=r.required_keywords, excluded_keywords=r.excluded_keywords, locations=r.locations,
            work_modes=r.work_modes, min_match_score=r.min_match_score, daily_email_cap=r.daily_email_cap,
            version=x.version+1
        from jsonb_to_record(settings) as r(name text, enabled boolean, mode text, target_titles text[],
            required_keywords text[], excluded_keywords text[], locations text[], work_modes text[],
            min_match_score smallint, daily_email_cap smallint)
        where x.user_id=app.candidate_subject() and x.id=rule_id and x.version=expected_version
        returning x.id
    )
    select exists (select from updated);
$$;

create function app.candidate_rule_request_digest(rule_id uuid)
returns bytea
language sql stable security definer
set search_path = pg_catalog
as $$
    select r.request_digest from app.rules r where r.user_id=app.candidate_subject() and r.id=rule_id;
$$;

alter function app.create_candidate_rule(uuid, jsonb, bytea) owner to ojt_rule_executor;
alter function app.patch_candidate_rule(uuid, bigint, jsonb) owner to ojt_rule_executor;
alter function app.candidate_rule_request_digest(uuid) owner to ojt_rule_executor;
revoke execute on function app.create_candidate_rule(uuid, jsonb, bytea),
    app.patch_candidate_rule(uuid, bigint, jsonb), app.candidate_rule_request_digest(uuid) from public;
grant execute on function app.create_candidate_rule(uuid, jsonb, bytea),
    app.patch_candidate_rule(uuid, bigint, jsonb), app.candidate_rule_request_digest(uuid) to ojt_api;
revoke create on schema app from ojt_rule_executor;
revoke ojt_rule_executor from current_user;

commit;
