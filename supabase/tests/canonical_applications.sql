-- Requires a disposable loopback PostgreSQL database, a fixture auth.users table and both migrations.
create extension dblink;
create schema discovery_fixture;

insert into auth.users (id) values
    ('10000000-0000-4000-8000-000000000001'),
    ('10000000-0000-4000-8000-000000000002');
insert into app.profiles (user_id) select id from auth.users;
insert into app.rules (user_id, id, name, target_titles, request_digest)
select id, '20000000-0000-4000-8000-000000000001', 'Internships', array['Software Engineer Intern'],
    decode(repeat('ab', 32), 'hex')
from auth.users;
insert into app.cv_versions (user_id, id, original_filename, media_type, object_key, byte_size,
    sha256, request_digest, parse_state, extracted_text, structured_cv, parser_version)
select id, '30000000-0000-4000-8000-000000000001', 'cv.pdf', 'application/pdf',
    id || '/cv/30000000-0000-4000-8000-000000000001/cv.pdf', 1,
    decode(repeat('ab', 32), 'hex'), decode(repeat('cd', 32), 'hex'), 'ready', 'Fixture', '{}', 'test'
from auth.users;

create function discovery_fixture.ingest(owner_id uuid, board text, hold_transaction boolean)
returns integer
language plpgsql
as $$
declare
    canonical_id uuid;
    listing_id uuid;
begin
    insert into app.opportunities (user_id, company_normalized, role_normalized, company, title,
        first_seen_at, last_seen_at)
    values (owner_id, 'fixture labs', 'software engineer intern', 'Fixture Labs',
        'Software Engineer Intern', now(), now())
    on conflict (user_id, company_normalized, role_normalized) do update
        set last_seen_at = greatest(app.opportunities.last_seen_at, excluded.last_seen_at)
    returning id into canonical_id;

    insert into app.listing_sources (user_id, opportunity_id, platform, adapter_id, external_key,
        company, title, description, instructions, content_sha256, first_seen_at, last_seen_at, availability)
    values (owner_id, canonical_id, board, board, 'id:fixture', 'Fixture Labs', 'Software Engineer Intern',
        'Fixture posting', '{}', decode(repeat('ab', 32), 'hex'), now(), now(), 'open')
    returning id into listing_id;

    insert into app.applications (user_id, opportunity_id, company_normalized, role_normalized,
        rule_id, rule_version, cv_version_id, selected_source_id, rule_snapshot, source_snapshot,
        match_evidence, score_version, match_score, workflow)
    values (owner_id, canonical_id, 'fixture labs', 'software engineer intern',
        '20000000-0000-4000-8000-000000000001', 1, '30000000-0000-4000-8000-000000000001',
        listing_id, '{}', '{}', '{}', 'test', 100, 'draft_pending')
    on conflict (user_id, company_normalized, role_normalized) do nothing;

    if hold_transaction then
        perform pg_advisory_xact_lock(45043);
    end if;
    return 1;
end;
$$;

do $$
declare
    owner_a constant uuid := '10000000-0000-4000-8000-000000000001';
    owner_b constant uuid := '10000000-0000-4000-8000-000000000002';
    destination text := format('hostaddr=127.0.0.1 port=%s dbname=%s user=%s',
        current_setting('port'), current_database(), current_user);
    race_a_pid integer;
    race_b_pid integer;
    deadline timestamptz;
    draft_id uuid;
begin
    perform dblink_connect('race_a', destination);
    perform dblink_connect('race_b', destination);
    select pid into race_a_pid from dblink('race_a', 'select pg_backend_pid()') as result(pid integer);
    select pid into race_b_pid from dblink('race_b', 'select pg_backend_pid()') as result(pid integer);

    perform pg_advisory_lock(45043);
    perform dblink_send_query('race_a', format('select discovery_fixture.ingest(%L, %L, true)', owner_a, 'linkedin'));
    deadline := clock_timestamp() + interval '5 seconds';
    while not (pg_backend_pid() = any(pg_blocking_pids(race_a_pid))) loop
        if clock_timestamp() >= deadline then raise exception 'First transaction did not hold the role'; end if;
        perform pg_sleep(0.01);
    end loop;

    perform dblink_send_query('race_b', format('select discovery_fixture.ingest(%L, %L, false)', owner_a, 'jobstreet'));
    deadline := clock_timestamp() + interval '5 seconds';
    while not (race_a_pid = any(pg_blocking_pids(race_b_pid))) loop
        if clock_timestamp() >= deadline then raise exception 'Second transaction did not contend for the same role'; end if;
        perform pg_sleep(0.01);
    end loop;

    perform pg_advisory_unlock(45043);
    perform result.done from dblink_get_result('race_a') as result(done integer);
    perform result.done from dblink_get_result('race_b') as result(done integer);
    perform dblink_disconnect('race_a');
    perform dblink_disconnect('race_b');

    if (select count(*) from app.applications where user_id = owner_a) <> 1
        or (select count(*) from app.opportunities where user_id = owner_a) <> 1
        or (select count(*) from app.listing_sources where user_id = owner_a) <> 2 then
        raise exception 'Expected one application and opportunity with two source observations';
    end if;

    perform discovery_fixture.ingest(owner_b, 'jobstreet', false);
    if (select count(*) from app.applications where user_id = owner_b) <> 1 then
        raise exception 'Another candidate could not track the same role';
    end if;

    insert into app.drafts (user_id, application_id, revision, cv_version_id, source_id,
        source_snapshot, template_version, portal_answers, claim_citations, created_by)
    select user_id, id, 1, cv_version_id, selected_source_id, '{}', 'test', '[]', '[]', 'worker'
    from app.applications where user_id = owner_a
    returning id into draft_id;

    begin
        insert into app.drafts (user_id, application_id, revision, cv_version_id, source_id,
            source_snapshot, template_version, portal_answers, claim_citations, created_by)
        select user_id, id, 1, cv_version_id, selected_source_id, '{}', 'test', '[]', '[]', 'worker'
        from app.applications where user_id = owner_a;
        raise exception 'Duplicate application draft revision was accepted';
    exception when unique_violation then
        null;
    end;

    begin
        update app.applications set current_draft_id = draft_id where user_id = owner_b;
        raise exception 'Foreign application draft accepted';
    exception when foreign_key_violation then
        null;
    end;
end;
$$;
