begin;

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

create table app.opportunities (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    company_normalized text not null check (char_length(btrim(company_normalized)) > 0),
    role_normalized text not null check (char_length(btrim(role_normalized)) > 0),
    company text not null,
    title text not null,
    first_seen_at timestamptz not null,
    last_seen_at timestamptz not null check (last_seen_at >= first_seen_at),
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, id),
    unique (user_id, company_normalized, role_normalized),
    unique (user_id, id, company_normalized, role_normalized)
);

create index opportunities_owner_last_seen_idx on app.opportunities (user_id, last_seen_at, id);
create index opportunities_company_search_idx on app.opportunities
    using gin (lower(company) extensions.gin_trgm_ops);
create index opportunities_title_search_idx on app.opportunities
    using gin (lower(title) extensions.gin_trgm_ops);

create table app.listing_sources (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    opportunity_id uuid not null,
    platform text not null,
    adapter_id text not null,
    external_key text not null,
    listing_url text check (listing_url like 'https://%'),
    company text not null,
    title text not null,
    description text not null,
    location text,
    work_mode text check (work_mode in ('remote', 'hybrid', 'onsite')),
    application_method text check (application_method in ('direct_email', 'external_portal')),
    recruiter_email text,
    portal_url text check (portal_url like 'https://%'),
    subject_template text,
    cover_letter_required boolean,
    instructions jsonb not null check (jsonb_typeof(instructions) = 'object'),
    content_sha256 bytea not null check (octet_length(content_sha256) = 32),
    posted_at timestamptz,
    expires_at timestamptz,
    first_seen_at timestamptz not null,
    last_seen_at timestamptz not null check (last_seen_at >= first_seen_at),
    availability text not null check (availability in ('open', 'closed', 'unknown')),
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, id),
    unique (user_id, adapter_id, external_key),
    unique (user_id, opportunity_id, id),
    foreign key (user_id, opportunity_id) references app.opportunities (user_id, id) on delete restrict,
    constraint listing_source_destination check ((
        (application_method is null and recruiter_email is null and portal_url is null)
        or (application_method = 'direct_email' and recruiter_email is not null)
        or (application_method = 'external_portal' and coalesce(portal_url, listing_url) is not null)
    ) is true)
);

create index listing_sources_owner_platform_idx
    on app.listing_sources (user_id, platform, opportunity_id);

create table app.applications (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    opportunity_id uuid not null,
    company_normalized text not null,
    role_normalized text not null,
    rule_id uuid not null,
    rule_version bigint not null check (rule_version > 0),
    cv_version_id uuid not null,
    selected_source_id uuid not null,
    rule_snapshot jsonb not null check (jsonb_typeof(rule_snapshot) = 'object'),
    source_snapshot jsonb not null check (jsonb_typeof(source_snapshot) = 'object'),
    match_evidence jsonb not null check (jsonb_typeof(match_evidence) = 'object'),
    score_version text not null,
    match_score smallint not null check (match_score between 0 and 100),
    workflow text not null check (workflow in (
        'draft_pending', 'needs_review', 'queued', 'sending', 'delivery_unknown', 'sent',
        'portal_ready', 'portal_submitted', 'closed'
    )),
    derived_status text not null default 'prospect' check (derived_status in (
        'prospect', 'applied', 'replied', 'interview_invite', 'assessment', 'rejected', 'withdrawn'
    )),
    status_override text check (status_override in (
        'applied', 'replied', 'interview_invite', 'assessment', 'rejected', 'withdrawn'
    )),
    status_message_id uuid,
    current_draft_id uuid,
    approved_draft_id uuid,
    applied_at timestamptz,
    last_reply_at timestamptz,
    hold_reason text,
    version bigint not null default 1 check (version > 0),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (user_id, id),
    unique (user_id, company_normalized, role_normalized),
    unique (user_id, opportunity_id),
    foreign key (user_id, opportunity_id, company_normalized, role_normalized)
        references app.opportunities (user_id, id, company_normalized, role_normalized) on delete restrict,
    foreign key (user_id, rule_id) references app.rules (user_id, id) on delete restrict,
    foreign key (user_id, cv_version_id) references app.cv_versions (user_id, id) on delete restrict,
    foreign key (user_id, opportunity_id, selected_source_id)
        references app.listing_sources (user_id, opportunity_id, id) on delete restrict,
    constraint applications_applied_time check (
        (applied_at is not null) = (workflow in ('sent', 'portal_submitted'))
    )
);

create index applications_owner_workflow_idx on app.applications (user_id, workflow, created_at, id);
create index applications_owner_status_idx
    on app.applications (user_id, (coalesce(status_override, derived_status)), id);
create index applications_owner_score_idx on app.applications (user_id, match_score, id);
create index applications_owner_applied_idx on app.applications (user_id, applied_at, id);
create index applications_owner_created_idx on app.applications (user_id, created_at, id);
create index applications_owner_rule_idx on app.applications (user_id, rule_id);
create index applications_owner_cv_idx on app.applications (user_id, cv_version_id);

create table app.drafts (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    application_id uuid not null,
    revision integer not null check (revision > 0),
    cv_version_id uuid not null,
    source_id uuid not null,
    source_snapshot jsonb not null check (jsonb_typeof(source_snapshot) = 'object'),
    template_version text not null,
    model_version text,
    recipient text,
    subject text,
    body_text text,
    cover_letter_text text,
    portal_answers jsonb not null check (jsonb_typeof(portal_answers) = 'array'),
    claim_citations jsonb not null check (jsonb_typeof(claim_citations) = 'array'),
    review_flags text[] not null default '{}' check (
        coalesce(array_ndims(review_flags), 1) = 1 and array_position(review_flags, null) is null
    ),
    letter_object_key text unique,
    letter_filename text,
    letter_sha256 bytea check (octet_length(letter_sha256) = 32),
    letter_size bigint check (letter_size > 0),
    created_by text not null check (created_by in ('worker', 'candidate')),
    created_at timestamptz not null default now(),
    unique (user_id, id),
    unique (user_id, application_id, revision),
    unique (user_id, application_id, id),
    foreign key (user_id, application_id) references app.applications (user_id, id) on delete restrict,
    foreign key (user_id, cv_version_id) references app.cv_versions (user_id, id) on delete restrict,
    foreign key (user_id, source_id) references app.listing_sources (user_id, id) on delete restrict,
    constraint draft_complete_artifact check (
        num_nonnulls(letter_object_key, letter_filename, letter_sha256, letter_size) in (0, 4)
    )
);

create index drafts_owner_cv_idx on app.drafts (user_id, cv_version_id);
create index drafts_owner_source_idx on app.drafts (user_id, source_id);

alter table app.applications
    add constraint applications_current_draft_fk foreign key (user_id, id, current_draft_id)
        references app.drafts (user_id, application_id, id) on delete restrict,
    add constraint applications_approved_draft_fk foreign key (user_id, id, approved_draft_id)
        references app.drafts (user_id, application_id, id) on delete restrict;

create trigger opportunities_advance_row_version before update on app.opportunities
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger listing_sources_advance_row_version before update on app.listing_sources
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger applications_advance_row_version before update on app.applications
    for each row when (old is distinct from new) execute function app.advance_row_version();

alter table app.opportunities enable row level security;
alter table app.opportunities force row level security;
alter table app.listing_sources enable row level security;
alter table app.listing_sources force row level security;
alter table app.applications enable row level security;
alter table app.applications force row level security;
alter table app.drafts enable row level security;
alter table app.drafts force row level security;

commit;
