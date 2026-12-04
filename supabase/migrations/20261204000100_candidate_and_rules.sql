begin;

create schema app;
revoke all on schema app from public;

create function app.advance_row_version()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
    new.version := old.version + 1;
    new.updated_at := statement_timestamp();
    return new;
end;
$$;
revoke execute on function app.advance_row_version() from public;

create function app.valid_rule_values(phrases text[])
returns boolean
language sql
immutable
strict
set search_path = pg_catalog
as $$
    select coalesce(array_ndims(phrases), 1) = 1
        and coalesce(array_lower(phrases, 1), 1) = 1
        and cardinality(phrases) <= 50
        and count(distinct value) = cardinality(phrases)
        and coalesce(bool_and(value = btrim(value) and char_length(value) between 1 and 120), true)
    from unnest(phrases) as item(value);
$$;
revoke execute on function app.valid_rule_values(text[]) from public;

create table app.profiles (
    user_id uuid primary key references auth.users (id) on delete restrict,
    full_name text check (
        full_name = btrim(full_name) and char_length(full_name) between 1 and 120
    ),
    time_zone text not null default 'Asia/Manila' check (time_zone <> ''),
    daily_email_cap smallint not null default 10 check (daily_email_cap between 0 and 100),
    active_cv_version_id uuid,
    quota_window_start timestamptz,
    quota_window_end timestamptz,
    quota_zone text,
    next_send_at timestamptz,
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint profiles_quota_window check (
        num_nonnulls(quota_window_start, quota_window_end, quota_zone) = 0
        or (num_nonnulls(quota_window_start, quota_window_end, quota_zone) = 3
            and quota_window_end > quota_window_start)
    )
);

create table app.cv_versions (
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    id uuid not null,
    original_filename text not null check (char_length(btrim(original_filename)) > 0),
    media_type text not null check (media_type in (
        'application/pdf',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    )),
    object_key text not null unique,
    byte_size bigint not null check (byte_size between 1 and 10485760),
    sha256 bytea not null check (octet_length(sha256) = 32),
    request_digest bytea not null check (octet_length(request_digest) = 32),
    parse_state text not null default 'uploaded' check (
        parse_state in ('uploaded', 'processing', 'ready', 'failed')
    ),
    extracted_text text,
    structured_cv jsonb check (jsonb_typeof(structured_cv) = 'object'),
    parser_version text,
    failure_code text,
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (user_id, id),
    constraint cv_version_ready_evidence check (
        parse_state <> 'ready'
        or num_nonnulls(extracted_text, structured_cv, parser_version) = 3
    )
);

alter table app.profiles
    add constraint profiles_active_cv_owner_fk
    foreign key (user_id, active_cv_version_id)
    references app.cv_versions (user_id, id) on delete restrict;

create index cv_versions_owner_created_idx
    on app.cv_versions (user_id, created_at, id);

create table app.rules (
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    id uuid not null,
    name text not null check (name = btrim(name) and char_length(name) between 1 and 100),
    enabled boolean not null default true,
    mode text not null default 'approval_queue' check (mode in ('approval_queue', 'auto_send')),
    target_titles text[] not null check (
        cardinality(target_titles) >= 1 and app.valid_rule_values(target_titles)
    ),
    required_keywords text[] not null default '{}' check (app.valid_rule_values(required_keywords)),
    excluded_keywords text[] not null default '{}' check (app.valid_rule_values(excluded_keywords)),
    locations text[] not null default '{}' check (app.valid_rule_values(locations)),
    work_modes text[] not null default '{}' check (
        app.valid_rule_values(work_modes)
        and work_modes <@ array['remote', 'hybrid', 'onsite']::text[]
    ),
    min_match_score smallint not null default 70 check (min_match_score between 0 and 100),
    daily_email_cap smallint not null default 5 check (daily_email_cap between 0 and 100),
    request_digest bytea not null check (octet_length(request_digest) = 32),
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (user_id, id),
    constraint rules_disjoint_keywords check (not (required_keywords && excluded_keywords))
);

create index rules_enabled_owner_created_idx
    on app.rules (user_id, created_at, id) where enabled;

create trigger profiles_advance_row_version before update on app.profiles
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger cv_versions_advance_row_version before update on app.cv_versions
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger rules_advance_row_version before update on app.rules
    for each row when (old is distinct from new) execute function app.advance_row_version();

alter table app.profiles enable row level security;
alter table app.profiles force row level security;
alter table app.cv_versions enable row level security;
alter table app.cv_versions force row level security;
alter table app.rules enable row level security;
alter table app.rules force row level security;

commit;
