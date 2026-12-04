begin;

create role ojt_qualification_executor nologin;
grant ojt_qualification_executor to current_user with admin option;
grant usage, create on schema app to ojt_qualification_executor;
grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz)
    to ojt_qualification_executor;

grant select (user_id, active_cv_version_id) on app.profiles to ojt_discovery, ojt_qualification_executor;
grant select (user_id, id, structured_cv, parser_version, parse_state) on app.cv_versions
    to ojt_discovery, ojt_qualification_executor;
create policy qualification_read_profile on app.profiles for select to ojt_discovery, ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate'])));
create policy qualification_read_active_cv on app.cv_versions for select to ojt_discovery, ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate'])) and parse_state = 'ready'
        and exists (select from app.profiles p where p.user_id = cv_versions.user_id
            and p.active_cv_version_id = cv_versions.id));

grant update (active_cv_version_id) on app.profiles to ojt_qualification_executor;
grant select (user_id, id, enabled, version, min_match_score), update (enabled) on app.rules
    to ojt_qualification_executor;
grant select (user_id, id, company_normalized, role_normalized, version, requires_distinct_vacancy_review),
    update (version) on app.opportunities to ojt_qualification_executor;
grant select (user_id, id, opportunity_id, version, is_current, availability, expires_at, application_method),
    update (version) on app.listing_sources to ojt_qualification_executor;

create policy qualification_lock_profile on app.profiles for update to ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate']))) with check (false);
create policy qualification_lock_rule on app.rules to ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate']))) with check (false);
create policy qualification_lock_opportunity on app.opportunities to ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate']))) with check (false);
create policy qualification_lock_source on app.listing_sources to ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate']))) with check (false);

grant insert, select (id, user_id, company_normalized, role_normalized) on app.applications to ojt_qualification_executor;
create policy qualification_create_application on app.applications for insert to ojt_qualification_executor
    with check (user_id = (select app.worker_subject(array['evaluate'])));
create policy qualification_return_application on app.applications for select to ojt_qualification_executor
    using (user_id = (select app.worker_subject(array['evaluate'])));
grant insert on app.jobs to ojt_qualification_executor;
create policy qualification_enqueue_packet on app.jobs for insert to ojt_qualification_executor
    with check (kind = 'tailor' and user_id = (select app.worker_subject(array['evaluate'])));

create function app.record_qualification(expected_opportunity_version bigint, expected_cv_id uuid,
    winning_rule jsonb, winning_source jsonb, evidence jsonb, score smallint, scorer text)
returns uuid
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    role_id uuid;
    opportunity record;
    selected_rule uuid := (winning_rule->>'id')::uuid;
    selected_rule_version bigint := (winning_rule->>'version')::bigint;
    selected_source uuid := (winning_source->>'id')::uuid;
    selected_method text;
    new_application uuid;
    reason text;
begin
    if lease.id is null or lease.kind <> 'evaluate' or not app.lock_job(lease.id, lease.lease_token) then return null; end if;
    role_id := (lease.payload->>'opportunity_id')::uuid;

    perform from app.profiles p where p.user_id = lease.user_id and p.active_cv_version_id = expected_cv_id for share;
    if not found or not exists (select from app.cv_versions c where c.user_id = lease.user_id
        and c.id = expected_cv_id and c.parse_state = 'ready') then
        raise serialization_failure using message = 'Active CV changed during qualification';
    end if;
    perform from app.rules r where r.user_id = lease.user_id and r.id = selected_rule
        and r.version = selected_rule_version and r.enabled and score >= r.min_match_score for share;
    if not found then raise serialization_failure using message = 'Rule changed during qualification'; end if;

    select o.company_normalized, o.role_normalized, o.requires_distinct_vacancy_review into opportunity
    from app.opportunities o where o.user_id = lease.user_id and o.id = role_id
        and o.version = expected_opportunity_version for share;
    if not found then raise serialization_failure using message = 'Opportunity changed during qualification'; end if;

    select s.application_method into selected_method from app.listing_sources s
    where s.user_id = lease.user_id and s.opportunity_id = role_id and s.id = selected_source
        and s.version = (winning_source->>'version')::bigint and s.is_current
        and s.availability <> 'closed' and (s.expires_at is null or s.expires_at > clock_timestamp()) for share;
    if not found then raise serialization_failure using message = 'Posting changed during qualification'; end if;

    reason := case
        when selected_method is null then 'missing_destination'
        when selected_method = 'direct_email' and opportunity.requires_distinct_vacancy_review then 'distinct_vacancy_review'
        when selected_method = 'direct_email' and evidence->>'empty_requirement_set' = 'true' then 'empty_requirements'
    end;
    insert into app.applications (user_id, opportunity_id, company_normalized, role_normalized,
        rule_id, rule_version, cv_version_id, selected_source_id, rule_snapshot, source_snapshot,
        match_evidence, score_version, match_score, workflow, hold_reason)
    values (lease.user_id, role_id, opportunity.company_normalized, opportunity.role_normalized,
        selected_rule, selected_rule_version, expected_cv_id, selected_source, winning_rule,
        winning_source, evidence, scorer, score,
        case when selected_method is null then 'needs_review' else 'draft_pending' end, reason)
    on conflict (user_id, company_normalized, role_normalized) do nothing
    returning id into new_application;

    if new_application is not null then
        insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
        values (lease.user_id, 'tailor', new_application::text,
            jsonb_build_object('application_id', new_application, 'application_version', 1), clock_timestamp(), 5);
    end if;
    return new_application;
end;
$$;

create function app.retry_qualification()
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    select app.finish_job(lease.id, lease.lease_token, 'qualification_retry',
        clock_timestamp() + make_interval(secs => least(300, 5 * power(2, lease.attempts - 1) + random() * 5)))
    from app.attached_job() lease where lease.kind = 'evaluate';
$$;

alter function app.record_qualification(bigint, uuid, jsonb, jsonb, jsonb, smallint, text) owner to ojt_qualification_executor;
alter function app.retry_qualification() owner to ojt_qualification_executor;
revoke execute on function app.record_qualification(bigint, uuid, jsonb, jsonb, jsonb, smallint, text),
    app.retry_qualification() from public;
grant execute on function app.record_qualification(bigint, uuid, jsonb, jsonb, jsonb, smallint, text),
    app.retry_qualification() to ojt_discovery;
revoke create on schema app from ojt_qualification_executor;
revoke ojt_qualification_executor from current_user;

commit;
