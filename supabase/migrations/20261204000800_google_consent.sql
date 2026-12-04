begin;

create role ojt_oauth_executor nologin;
grant ojt_oauth_executor to current_user with admin option;
grant usage, create on schema app to ojt_oauth_executor;
grant execute on function app.candidate_subject(), app.valid_rule_values(text[]) to ojt_oauth_executor;
grant select, insert on app.oauth_attempts to ojt_oauth_executor;
grant update (consumed_at, verifier_ciphertext) on app.oauth_attempts to ojt_oauth_executor;
grant select, insert on app.gmail_connections to ojt_oauth_executor;
grant update (mailbox_email, scopes, state, connected_at, disconnected_at, token_ciphertext,
    wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version)
    on app.gmail_connections to ojt_oauth_executor;
grant select (user_id), update (user_id) on app.profiles to ojt_oauth_executor;

create policy oauth_attempt_insert_owned on app.oauth_attempts for insert to ojt_oauth_executor
    with check (user_id = (select app.candidate_subject()));
create policy oauth_attempt_consume on app.oauth_attempts for select to ojt_oauth_executor using (true);
create policy oauth_attempt_consume_update on app.oauth_attempts for update to ojt_oauth_executor
    using (consumed_at is null) with check (consumed_at is not null and verifier_ciphertext is null);
create policy oauth_connection_owned on app.gmail_connections to ojt_oauth_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));
create policy oauth_profile_lock_owned on app.profiles to ojt_oauth_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));

create function app.begin_google_consent(
    attempt_id uuid, state_hash bytea, browser_hash bytea, nonce_hash bytea, sealed_verifier bytea
)
returns timestamptz
language sql security definer
set search_path = pg_catalog
as $$
    insert into app.oauth_attempts (
        id, user_id, state_digest, browser_binding_digest, oidc_nonce_digest, verifier_ciphertext, expires_at
    ) values (
        attempt_id, app.candidate_subject(), state_hash, browser_hash, nonce_hash, sealed_verifier,
        statement_timestamp() + interval '10 minutes'
    )
    returning expires_at;
$$;

create function app.consume_google_consent(state_hash bytea, browser_hash bytea)
returns table (attempt_id uuid, user_id uuid, oidc_nonce_digest bytea, verifier_ciphertext bytea)
language sql security definer
set search_path = pg_catalog
as $$
    with previous as (
        select a.id, a.user_id, a.oidc_nonce_digest, a.verifier_ciphertext
        from app.oauth_attempts a
        where a.state_digest = state_hash and a.browser_binding_digest = browser_hash
            and a.consumed_at is null and a.expires_at > clock_timestamp()
        for update
    ),
    consumed as (
        update app.oauth_attempts a
        set consumed_at = clock_timestamp(), verifier_ciphertext = null
        from previous p
        where a.id = p.id and a.consumed_at is null and a.expires_at > clock_timestamp()
        returning a.id
    )
    select p.id, p.user_id, p.oidc_nonce_digest, p.verifier_ciphertext
    from previous p join consumed c on c.id = p.id;
$$;

create function app.read_google_grant(account_subject text)
returns table (
    id uuid, version bigint, state text, token_ciphertext bytea, wrapped_key bytea,
    kms_key_ref text, nonce bytea, auth_tag bytea, crypto_version smallint
)
language sql security definer
set search_path = pg_catalog
as $$
    select c.id, c.version, c.state, c.token_ciphertext, c.wrapped_key, c.kms_key_ref,
        c.nonce, c.auth_tag, c.crypto_version
    from app.gmail_connections c
    where c.user_id = app.candidate_subject() and c.google_subject = account_subject;
$$;

create function app.save_google_grant(
    connection_id uuid, expected_version bigint, account_subject text, address text, granted_scopes text[],
    token_bytes bytea, encrypted_key bytea, key_ref text, token_nonce bytea, token_tag bytea, token_version smallint
)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    owner_id uuid := app.candidate_subject();
    existing app.gmail_connections;
begin
    perform 1 from app.profiles where user_id = owner_id for update;
    if not found then return false; end if;

    select * into existing from app.gmail_connections c
        where c.user_id = owner_id and c.google_subject = account_subject for update;
    if found then
        if existing.id <> connection_id or existing.version is distinct from expected_version then
            return false;
        end if;
    elsif expected_version is not null then
        return false;
    end if;

    update app.gmail_connections c
    set state = 'disconnected', disconnected_at = clock_timestamp(),
        token_ciphertext = null, wrapped_key = null, kms_key_ref = null,
        nonce = null, auth_tag = null, crypto_version = null
    where c.user_id = owner_id and c.id <> connection_id and c.state <> 'disconnected';

    insert into app.gmail_connections (
        id, user_id, google_subject, mailbox_email, scopes, state, connected_at,
        token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version
    ) values (
        connection_id, owner_id, account_subject, address, granted_scopes, 'connected', clock_timestamp(),
        token_bytes, encrypted_key, key_ref, token_nonce, token_tag, token_version
    )
    on conflict (user_id, google_subject) do update set
        mailbox_email = excluded.mailbox_email, scopes = excluded.scopes,
        state = excluded.state, connected_at = excluded.connected_at, disconnected_at = null,
        token_ciphertext = excluded.token_ciphertext, wrapped_key = excluded.wrapped_key,
        kms_key_ref = excluded.kms_key_ref, nonce = excluded.nonce, auth_tag = excluded.auth_tag,
        crypto_version = excluded.crypto_version;
    return true;
end;
$$;

alter function app.begin_google_consent(uuid, bytea, bytea, bytea, bytea) owner to ojt_oauth_executor;
alter function app.consume_google_consent(bytea, bytea) owner to ojt_oauth_executor;
alter function app.read_google_grant(text) owner to ojt_oauth_executor;
alter function app.save_google_grant(uuid, bigint, text, text, text[], bytea, bytea, text, bytea, bytea, smallint)
    owner to ojt_oauth_executor;
revoke execute on function app.begin_google_consent(uuid, bytea, bytea, bytea, bytea),
    app.consume_google_consent(bytea, bytea), app.read_google_grant(text),
    app.save_google_grant(uuid, bigint, text, text, text[], bytea, bytea, text, bytea, bytea, smallint) from public;
grant execute on function app.begin_google_consent(uuid, bytea, bytea, bytea, bytea),
    app.consume_google_consent(bytea, bytea), app.read_google_grant(text),
    app.save_google_grant(uuid, bigint, text, text, text[], bytea, bytea, text, bytea, bytea, smallint) to ojt_oauth;

revoke create on schema app from ojt_oauth_executor;
revoke ojt_oauth_executor from current_user;

commit;
