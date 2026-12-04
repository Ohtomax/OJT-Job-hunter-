begin;

create table app.jobs (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    version bigint not null default 1 check (version > 0),
    kind text not null check (kind in (
        'parse_cv', 'discover', 'evaluate', 'tailor', 'render_letter', 'dispatch',
        'reconcile', 'poll_thread', 'extract_reply'
    )),
    dedupe_key text not null check (btrim(dedupe_key) <> ''),
    payload jsonb not null check (jsonb_typeof(payload) = 'object'),
    state text not null default 'pending' check (state in ('pending', 'running', 'succeeded', 'dead')),
    available_at timestamptz not null,
    attempts integer not null default 0 check (attempts >= 0),
    max_attempts integer not null check (max_attempts > 0 and attempts <= max_attempts),
    lease_token uuid,
    lease_until timestamptz,
    last_error_code text,
    finished_at timestamptz,
    unique (user_id, id),
    unique (user_id, kind, dedupe_key),
    check (
        (state = 'running' and num_nonnulls(lease_token, lease_until) = 2)
        or (state <> 'running' and num_nonnulls(lease_token, lease_until) = 0)
    ),
    check ((state in ('succeeded', 'dead')) = (finished_at is not null))
);

create index jobs_due_by_kind_idx on app.jobs (kind, available_at, id) where state = 'pending';
create index jobs_running_lease_idx on app.jobs (lease_until, id) where state = 'running';

create table app.discovery_cursors (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    version bigint not null default 1 check (version > 0),
    rule_id uuid not null,
    rule_version bigint not null check (rule_version > 0),
    adapter_id text not null,
    query_digest bytea not null check (octet_length(query_digest) = 32),
    cursor_value text,
    last_success_at timestamptz,
    last_error_code text,
    unique (user_id, id),
    unique (user_id, rule_id, rule_version, adapter_id, query_digest),
    foreign key (user_id, rule_id) references app.rules (user_id, id) on delete restrict
);

create trigger jobs_advance_row_version before update on app.jobs
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger discovery_cursors_advance_row_version before update on app.discovery_cursors
    for each row when (old is distinct from new) execute function app.advance_row_version();

alter table app.jobs enable row level security;
alter table app.jobs force row level security;
alter table app.discovery_cursors enable row level security;
alter table app.discovery_cursors force row level security;

create function app.claim_job(requested_kind text, lease_seconds integer)
returns table (job_id uuid, user_id uuid, kind text, lease_token uuid, lease_until timestamptz, payload jsonb)
language sql
set search_path = pg_catalog
as $$
    with candidate as (
        select j.id
        from app.jobs as j
        where j.kind = requested_kind and lease_seconds between 1 and 900
            and j.attempts < j.max_attempts
            and ((j.state = 'pending' and j.available_at <= statement_timestamp())
                or (j.state = 'running' and j.lease_until <= statement_timestamp()))
        order by case j.state when 'pending' then j.available_at else j.lease_until end, j.id
        limit 1
        for update skip locked
    )
    update app.jobs as j
    set state = 'running', attempts = j.attempts + 1, lease_token = gen_random_uuid(),
        lease_until = clock_timestamp() + make_interval(secs => lease_seconds)
    from candidate where j.id = candidate.id
    returning j.id, j.user_id, j.kind, j.lease_token, j.lease_until, j.payload;
$$;

create function app.lock_job(job_id uuid, claim_token uuid)
returns boolean
language sql
set search_path = pg_catalog
as $$
    -- Lock the lease in the transaction before applying a job's domain writes.
    select exists (
        select 1 from app.jobs as j
        where j.id = job_id and j.lease_token = claim_token and j.state = 'running'
            and j.lease_until > clock_timestamp()
        for update
    );
$$;

create function app.renew_job(job_id uuid, claim_token uuid, lease_seconds integer)
returns boolean
language sql
set search_path = pg_catalog
as $$
    with renewal as (
        update app.jobs as j
        set lease_until = greatest(j.lease_until, clock_timestamp() + make_interval(secs => lease_seconds))
        where j.id = job_id and j.lease_token = claim_token and j.state = 'running'
            and j.lease_until > clock_timestamp() and lease_seconds between 1 and 900
        returning j.id
    )
    select exists (select 1 from renewal);
$$;

create function app.finish_job(job_id uuid, claim_token uuid, error_code text, retry_at timestamptz)
returns boolean
language sql
set search_path = pg_catalog
as $$
    with lease as (
        select j.id, error_code is not null and retry_at is not null
            and j.attempts < j.max_attempts as retry
        from app.jobs as j
        where j.id = job_id and j.lease_token = claim_token and j.state = 'running'
            and j.lease_until > clock_timestamp()
            and (error_code ~ '^[a-z0-9_]{1,80}$' or (error_code is null and retry_at is null))
        for update
    ),
    completion as (
        update app.jobs as j
        set state = case when lease.retry then 'pending' when error_code is null then 'succeeded' else 'dead' end,
            lease_token = null, lease_until = null,
            last_error_code = error_code,
            available_at = case when lease.retry then greatest(clock_timestamp(), retry_at) else j.available_at end,
            finished_at = case when not lease.retry then clock_timestamp() end
        from lease
        where j.id = lease.id
        returning j.id
    )
    select exists (select 1 from completion);
$$;

create function app.expire_exhausted_jobs()
returns integer
language sql
set search_path = pg_catalog
as $$
    with expired as (
        select j.id from app.jobs as j
        where j.state = 'running' and j.attempts = j.max_attempts and j.lease_until <= statement_timestamp()
        order by j.lease_until, j.id limit 100 for update skip locked
    ),
    completed as (
        update app.jobs as j set state = 'dead', lease_token = null, lease_until = null,
            last_error_code = 'lease_expired', finished_at = clock_timestamp()
        from expired where j.id = expired.id
        returning j.id
    )
    select count(*)::integer from completed;
$$;

revoke execute on function app.claim_job(text, integer), app.lock_job(uuid, uuid),
    app.renew_job(uuid, uuid, integer), app.finish_job(uuid, uuid, text, timestamptz),
    app.expire_exhausted_jobs() from public;

commit;
