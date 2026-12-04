begin;

create table app.oauth_attempts (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    state_digest bytea not null unique check (octet_length(state_digest) = 32),
    browser_binding_digest bytea not null check (octet_length(browser_binding_digest) = 32),
    oidc_nonce_digest bytea not null check (octet_length(oidc_nonce_digest) = 32),
    verifier_ciphertext bytea,
    expires_at timestamptz not null check (expires_at > created_at),
    consumed_at timestamptz,
    unique (user_id, id),
    check ((verifier_ciphertext is null) = (consumed_at is not null))
);

create index oauth_attempts_expiry_idx on app.oauth_attempts (expires_at);

create table app.gmail_connections (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    version bigint not null default 1 check (version > 0),
    google_subject text collate "C" not null check (char_length(google_subject) between 1 and 255),
    mailbox_email text not null check (mailbox_email = lower(btrim(mailbox_email)) and mailbox_email <> ''),
    scopes text[] not null default '{}' check (app.valid_rule_values(scopes)),
    state text not null check (state in ('connected', 'reauth_required', 'disconnected')),
    connected_at timestamptz not null,
    disconnected_at timestamptz,
    last_sync_at timestamptz,
    token_ciphertext bytea,
    wrapped_key bytea,
    kms_key_ref text,
    nonce bytea check (octet_length(nonce) = 12),
    auth_tag bytea check (octet_length(auth_tag) = 16),
    crypto_version smallint check (crypto_version > 0),
    unique (user_id, id),
    unique (user_id, google_subject),
    constraint gmail_connection_envelope check (
        (state = 'connected' and num_nonnulls(token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version) = 6)
        or (state = 'disconnected' and num_nonnulls(token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version) = 0)
        or (state = 'reauth_required' and num_nonnulls(token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version) in (0, 6))
    )
);

create unique index gmail_connections_active_owner_idx on app.gmail_connections (user_id)
    where state in ('connected', 'reauth_required');
create unique index gmail_connections_active_subject_idx on app.gmail_connections (google_subject)
    where state in ('connected', 'reauth_required');
create unique index gmail_connections_active_mailbox_idx on app.gmail_connections (mailbox_email)
    where state in ('connected', 'reauth_required');

create table app.dispatches (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    version bigint not null default 1 check (version > 0),
    application_id uuid not null,
    draft_id uuid not null,
    rule_id uuid not null,
    gmail_connection_id uuid not null,
    state text not null check (state in ('in_flight', 'nonaccepted', 'unknown', 'accepted')),
    rfc_message_id text not null unique,
    sender text not null,
    recipient text not null,
    subject text not null,
    body_text text not null,
    cover_letter_text text,
    attachment_manifest jsonb not null check (jsonb_typeof(attachment_manifest) = 'array'),
    payload_sha256 bytea not null check (octet_length(payload_sha256) = 32),
    attempt_no integer not null check (attempt_no > 0),
    handoff_at timestamptz not null,
    charge_window_start timestamptz not null,
    charge_window_end timestamptz not null,
    charge_zone text not null,
    jitter_seconds smallint not null check (jitter_seconds between 0 and 120),
    rejection_history jsonb not null default '[]' check (jsonb_typeof(rejection_history) = 'array'),
    last_error_code text,
    gmail_message_id text,
    gmail_thread_id text,
    accepted_at timestamptz,
    last_reconciled_at timestamptz,
    sync_status text not null default 'pending' check (sync_status in ('pending', 'current', 'unavailable')),
    last_sync_at timestamptz,
    unique (user_id, id),
    unique (user_id, application_id),
    unique (user_id, application_id, id),
    unique (user_id, gmail_connection_id, id),
    unique (user_id, application_id, id, gmail_connection_id, gmail_thread_id),
    foreign key (user_id, application_id) references app.applications (user_id, id) on delete restrict,
    foreign key (user_id, application_id, draft_id)
        references app.drafts (user_id, application_id, id) on delete restrict,
    foreign key (user_id, rule_id) references app.rules (user_id, id) on delete restrict,
    foreign key (user_id, gmail_connection_id) references app.gmail_connections (user_id, id) on delete restrict,
    check (charge_window_start <= handoff_at and handoff_at < charge_window_end),
    constraint dispatch_receipt check (
        (state = 'accepted' and num_nonnulls(gmail_message_id, gmail_thread_id, accepted_at) = 3)
        or (state <> 'accepted' and num_nonnulls(gmail_message_id, gmail_thread_id, accepted_at) = 0)
    )
);

create unique index dispatches_mailbox_message_idx
    on app.dispatches (gmail_connection_id, gmail_message_id) where gmail_message_id is not null;
create index dispatches_mailbox_thread_idx on app.dispatches (gmail_connection_id, gmail_thread_id);
create index dispatches_quota_idx on app.dispatches (user_id, charge_window_start, state, rule_id);
create index dispatches_unresolved_idx on app.dispatches (state, last_reconciled_at, id)
    where state in ('unknown', 'in_flight');
create index dispatches_rule_idx on app.dispatches (user_id, rule_id);

create table app.thread_messages (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    application_id uuid not null,
    dispatch_id uuid not null,
    gmail_connection_id uuid not null,
    gmail_message_id text not null,
    gmail_thread_id text not null,
    rfc_message_id text,
    direction text not null check (direction in ('outbound', 'inbound')),
    sender text not null,
    recipients text[] not null default '{}' check (
        coalesce(array_ndims(recipients), 1) = 1 and array_position(recipients, null) is null
    ),
    subject text not null,
    body_text text,
    provider_time timestamptz not null,
    attachments jsonb not null check (jsonb_typeof(attachments) = 'array'),
    body_state text not null check (body_state in ('complete', 'unavailable')),
    parse_state text not null check (parse_state in ('pending', 'complete', 'needs_review', 'failed', 'skipped')),
    parser_version text,
    classification text check (classification in ('replied', 'interview_invite', 'assessment', 'rejected')),
    extraction jsonb check (jsonb_typeof(extraction) = 'object'),
    processed_at timestamptz,
    unique (user_id, id),
    unique (user_id, application_id, id),
    unique (gmail_connection_id, gmail_message_id),
    foreign key (user_id, application_id, dispatch_id, gmail_connection_id, gmail_thread_id)
        references app.dispatches (user_id, application_id, id, gmail_connection_id, gmail_thread_id) on delete restrict,
    check ((body_text is null) = (body_state = 'unavailable'))
);

create index thread_messages_timeline_idx
    on app.thread_messages (user_id, application_id, provider_time, gmail_message_id);
create index thread_messages_dispatch_idx on app.thread_messages (user_id, application_id, dispatch_id);
alter table app.applications add constraint applications_status_message_fk
    foreign key (user_id, id, status_message_id)
    references app.thread_messages (user_id, application_id, id) on delete restrict;

create table app.action_items (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    version bigint not null default 1 check (version > 0),
    application_id uuid not null,
    thread_message_id uuid not null,
    item_key text not null,
    kind text not null check (kind in ('document', 'next_step')),
    label text not null,
    evidence_quote text not null,
    due_text text,
    due_at timestamptz,
    due_zone text,
    done boolean not null default false,
    completed_at timestamptz,
    unique (user_id, id),
    unique (user_id, thread_message_id, item_key),
    foreign key (user_id, application_id) references app.applications (user_id, id) on delete restrict,
    foreign key (user_id, application_id, thread_message_id)
        references app.thread_messages (user_id, application_id, id) on delete restrict,
    check (done = (completed_at is not null))
);

create index action_items_application_idx on app.action_items (user_id, application_id, thread_message_id);
create index action_items_due_by_application_idx on app.action_items (user_id, application_id, due_at)
    where not done and due_at is not null;
create index action_items_due_by_date_idx on app.action_items (user_id, due_at, application_id)
    where not done and due_at is not null;

create function app.protect_mail_binding()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
    if (new.id, new.user_id, new.google_subject) is distinct from (old.id, old.user_id, old.google_subject) then
        raise check_violation using message = 'A linked Google account cannot be reassigned';
    end if;
    return new;
end;
$$;
revoke execute on function app.protect_mail_binding() from public;

create function app.protect_dispatch_evidence()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
    if (new.id, new.user_id, new.application_id, new.draft_id, new.rule_id, new.gmail_connection_id,
        new.rfc_message_id, new.sender, new.recipient, new.subject, new.body_text, new.cover_letter_text,
        new.attachment_manifest, new.payload_sha256, new.created_at)
        is distinct from
       (old.id, old.user_id, old.application_id, old.draft_id, old.rule_id, old.gmail_connection_id,
        old.rfc_message_id, old.sender, old.recipient, old.subject, old.body_text, old.cover_letter_text,
        old.attachment_manifest, old.payload_sha256, old.created_at) then
        raise check_violation using message = 'A sealed dispatch payload cannot change';
    end if;
    if old.state = 'accepted' and
        (new.state, new.gmail_message_id, new.gmail_thread_id, new.accepted_at)
        is distinct from (old.state, old.gmail_message_id, old.gmail_thread_id, old.accepted_at) then
        raise check_violation using message = 'An accepted mail receipt cannot change';
    end if;
    return new;
end;
$$;
revoke execute on function app.protect_dispatch_evidence() from public;

create trigger gmail_connections_protect_binding before update on app.gmail_connections
    for each row execute function app.protect_mail_binding();
create trigger dispatches_protect_evidence before update on app.dispatches
    for each row execute function app.protect_dispatch_evidence();

create trigger gmail_connections_advance_row_version before update on app.gmail_connections
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger dispatches_advance_row_version before update on app.dispatches
    for each row when (old is distinct from new) execute function app.advance_row_version();
create trigger action_items_advance_row_version before update on app.action_items
    for each row when (old is distinct from new) execute function app.advance_row_version();

alter table app.oauth_attempts enable row level security;
alter table app.oauth_attempts force row level security;
alter table app.gmail_connections enable row level security;
alter table app.gmail_connections force row level security;
alter table app.dispatches enable row level security;
alter table app.dispatches force row level security;
alter table app.thread_messages enable row level security;
alter table app.thread_messages force row level security;
alter table app.action_items enable row level security;
alter table app.action_items force row level security;

commit;
