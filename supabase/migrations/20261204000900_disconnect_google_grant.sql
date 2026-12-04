begin;

grant ojt_oauth_executor to current_user with admin option;
grant create on schema app to ojt_oauth_executor;

create or replace function app.disconnect_google_grant()
returns table (
    id uuid, token_ciphertext bytea, wrapped_key bytea, kms_key_ref text,
    nonce bytea, auth_tag bytea, crypto_version smallint
)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    owner_id uuid := app.candidate_subject();
begin
    perform 1 from app.profiles p where p.user_id = owner_id for update;
    if not found then return; end if;

    return query
    with previous as (
        select c.id, c.token_ciphertext, c.wrapped_key, c.kms_key_ref, c.nonce, c.auth_tag, c.crypto_version
        from app.gmail_connections c where c.user_id = owner_id and c.state <> 'disconnected'
        for update
    ),
    cleared as (
        update app.gmail_connections c
        set state = 'disconnected', disconnected_at = clock_timestamp(),
            token_ciphertext = null, wrapped_key = null, kms_key_ref = null,
            nonce = null, auth_tag = null, crypto_version = null
        from previous p where c.id = p.id
        returning c.id
    )
    select p.id, p.token_ciphertext, p.wrapped_key, p.kms_key_ref, p.nonce, p.auth_tag, p.crypto_version
    from previous p join cleared c on c.id = p.id;
end;
$$;

alter function app.disconnect_google_grant() owner to ojt_oauth_executor;
revoke execute on function app.disconnect_google_grant() from public;
grant execute on function app.disconnect_google_grant() to ojt_oauth;
revoke create on schema app from ojt_oauth_executor;
revoke ojt_oauth_executor from current_user;

grant ojt_queue_executor to current_user with admin option;
grant create on schema app to ojt_queue_executor;

create function app.leased_mailbox(connection_id uuid)
returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
    select exists (select from app.attached_job() j
        where j.kind in ('dispatch', 'reconcile', 'poll_thread')
            and (j.payload->>'gmail_connection_id' = connection_id::text
                or (j.kind = 'dispatch' and not (j.payload ? 'gmail_connection_id'))));
$$;

alter function app.leased_mailbox(uuid) owner to ojt_queue_executor;
revoke execute on function app.leased_mailbox(uuid) from public;
grant execute on function app.leased_mailbox(uuid) to ojt_dispatch, ojt_reconcile, ojt_mail_poll;
revoke create on schema app from ojt_queue_executor;
revoke ojt_queue_executor from current_user;

alter policy leased_mail_envelope on app.gmail_connections using (
    state = 'connected'
    and user_id = (select app.worker_subject(array['dispatch','reconcile','poll_thread']))
    and app.leased_mailbox(id)
);

commit;
