-- Run against a disposable database with the candidate migration applied.
begin;

do $$
declare
    owner_a constant uuid := '10000000-0000-4000-8000-000000000001';
    owner_b constant uuid := '10000000-0000-4000-8000-000000000002';
    cv_a constant uuid := '20000000-0000-4000-8000-000000000001';
    cv_b constant uuid := '20000000-0000-4000-8000-000000000002';
    rule_id constant uuid := '30000000-0000-4000-8000-000000000001';
    digest constant bytea := decode(repeat('ab', 32), 'hex');
begin
    if (
        select count(*)
        from pg_catalog.pg_class as relation
        join pg_catalog.pg_namespace as namespace
            on namespace.oid = relation.relnamespace
        where namespace.nspname = 'app'
            and relation.relname in ('profiles', 'cv_versions', 'rules')
            and relation.relrowsecurity and relation.relforcerowsecurity
    ) <> 3 then
        raise exception 'Candidate tables require forced row-level security';
    end if;

    insert into auth.users (id) values (owner_a), (owner_b);
    insert into app.profiles (user_id) values (owner_a), (owner_b);

    insert into app.cv_versions (
        user_id, id, original_filename, media_type, object_key, byte_size, sha256, request_digest,
        parse_state, extracted_text, structured_cv, parser_version
    ) values (
        owner_a, cv_a, 'cv.pdf', 'application/pdf', owner_a || '/cv/' || cv_a || '/cv.pdf',
        1, digest, digest, 'ready', 'Fixture CV', '{}'::jsonb, 'fixture'
    ), (
        owner_b, cv_a, 'cv.pdf', 'application/pdf', owner_b || '/cv/' || cv_a || '/cv.pdf',
        1, digest, digest, 'ready', 'Fixture CV', '{}'::jsonb, 'fixture'
    ), (
        owner_b, cv_b, 'cv.pdf', 'application/pdf', owner_b || '/cv/' || cv_b || '/cv.pdf',
        1, digest, digest, 'ready', 'Fixture CV', '{}'::jsonb, 'fixture'
    );

    insert into app.rules (user_id, id, name, target_titles, request_digest)
    values
        (owner_a, rule_id, 'Internships', array['Software Engineer Intern'], digest),
        (owner_b, rule_id, 'Internships', array['Software Engineer Intern'], digest);

    if not exists (
        select from app.profiles where user_id = owner_a and full_name is null
            and time_zone = 'Asia/Manila' and daily_email_cap = 10 and version = 1
    ) then
        raise exception 'Unexpected profile defaults';
    end if;
    if not exists (
        select from app.rules where user_id = owner_a and id = rule_id and enabled
            and mode = 'approval_queue' and min_match_score = 70 and daily_email_cap = 5
            and cardinality(required_keywords) = 0 and version = 1
    ) then
        raise exception 'Unexpected rule defaults';
    end if;

    begin
        update app.profiles set active_cv_version_id = cv_b where user_id = owner_a;
        raise exception 'Cross-tenant active CV was accepted';
    exception when foreign_key_violation then
        null;
    end;

    begin
        update app.rules set target_titles = array['Intern', 'Intern'] where user_id = owner_a;
        raise exception 'Duplicate target titles were accepted';
    exception when check_violation then
        null;
    end;

    update app.profiles set active_cv_version_id = cv_a where user_id = owner_a;
    if not exists (
        select from app.profiles where user_id = owner_a and active_cv_version_id = cv_a
            and version = 2
    ) then
        raise exception 'Own active CV or version did not update';
    end if;
end;
$$;

rollback;
