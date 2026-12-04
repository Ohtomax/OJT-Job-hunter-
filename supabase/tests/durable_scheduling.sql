-- Run after the canonical application fixture on disposable PostgreSQL.
begin;

do $$
declare
    owner_a constant uuid := '10000000-0000-4000-8000-000000000001';
    first_claim record;
    next_claim record;
    final_claim record;
begin
    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (owner_a, 'parse_cv', 'fixture-cv', '{}', now(), 2);

    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (owner_a, 'parse_cv', 'fixture-cv', '{}', now(), 2)
    on conflict (user_id, kind, dedupe_key) do nothing;

    if (select count(*) from app.jobs where user_id = owner_a and kind = 'parse_cv') <> 1 then
        raise exception 'Equivalent work did not coalesce';
    end if;
    select * into strict first_claim from app.claim_job('parse_cv', 60);
    if not app.lock_job(first_claim.job_id, first_claim.lease_token)
        or not app.renew_job(first_claim.job_id, first_claim.lease_token, 90) then
        raise exception 'Current lease could not be locked and renewed';
    end if;
    if exists (select from app.claim_job('parse_cv', 60)) then
        raise exception 'An active job was claimed twice';
    end if;

    update app.jobs set lease_until = now() - interval '1 second' where id = first_claim.job_id;
    select * into strict next_claim from app.claim_job('parse_cv', 60);
    if next_claim.job_id <> first_claim.job_id or next_claim.lease_token = first_claim.lease_token then
        raise exception 'Reclaim did not replace the original lease token';
    end if;
    if app.lock_job(first_claim.job_id, first_claim.lease_token)
        or app.renew_job(first_claim.job_id, first_claim.lease_token, 60)
        or app.finish_job(first_claim.job_id, first_claim.lease_token, null, null) then
        raise exception 'A stale lease mutated the job after reclaim';
    end if;
    if not app.finish_job(next_claim.job_id, next_claim.lease_token, null, null) then
        raise exception 'Current lease could not finish its work';
    end if;
    if not exists (select from app.jobs where id = next_claim.job_id and state = 'succeeded') then
        raise exception 'Successful work did not reach its terminal state';
    end if;

    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (owner_a, 'parse_cv', 'fixture-final-attempt', '{}', now(), 1);
    select * into strict final_claim from app.claim_job('parse_cv', 60);
    update app.jobs set lease_until = now() - interval '1 second' where id = final_claim.job_id;
    if app.expire_exhausted_jobs() <> 1 then
        raise exception 'Expected one exhausted lease to expire';
    end if;
    if not exists (select from app.jobs where id = final_claim.job_id and state = 'dead') then
        raise exception 'An expired last attempt did not reach terminal failure';
    end if;
end;
$$;

rollback;
