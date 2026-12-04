-- Run after the canonical application fixture on disposable PostgreSQL.
begin;

do $$
declare
    owner_a constant uuid := '10000000-0000-4000-8000-000000000001';
    owner_b constant uuid := '10000000-0000-4000-8000-000000000002';
    mailbox_id uuid;
    app_a uuid;
    app_b uuid;
    dispatch_id uuid;
    message_id uuid;
begin
    select id into strict app_a from app.applications where user_id = owner_a;
    select id into strict app_b from app.applications where user_id = owner_b;

    insert into app.gmail_connections (user_id, google_subject, mailbox_email, state, connected_at)
    values (owner_a, 'fixture-account-a', 'original@example.test', 'reauth_required', now())
    returning id into mailbox_id;
    update app.gmail_connections set mailbox_email = 'renamed@example.test' where id = mailbox_id;

    begin
        insert into app.gmail_connections (user_id, google_subject, mailbox_email, state, connected_at)
        values (owner_b, 'fixture-account-a', 'alias@example.test', 'reauth_required', now());
        raise exception 'Another owner acquired the active Google subject';
    exception when unique_violation then
        null;
    end;

    begin
        update app.gmail_connections set google_subject = 'subject-b' where id = mailbox_id;
        raise exception 'Historical Google subject was reassigned';
    exception when check_violation then
        null;
    end;

    insert into app.dispatches (user_id, application_id, draft_id, rule_id, gmail_connection_id,
        state, rfc_message_id, sender, recipient, subject, body_text, attachment_manifest, payload_sha256,
        attempt_no, handoff_at, charge_window_start, charge_window_end, charge_zone, jitter_seconds,
        gmail_message_id, gmail_thread_id, accepted_at)
    select a.user_id, a.id, d.id, a.rule_id, mailbox_id,
        'accepted', '<fixture@example.test>', 'renamed@example.test', 'recruiter@example.test', 'Subject', 'Body',
        '[]', decode(repeat('ab', 32), 'hex'), 1, now(), now() - interval '1 hour', now() + interval '1 hour',
        'Asia/Manila', 0, 'gmail-sent', 'gmail-thread', now()
    from app.applications a join app.drafts d on d.application_id = a.id and d.user_id = a.user_id
    where a.id = app_a
    returning id into dispatch_id;

    begin
        insert into app.dispatches (user_id, application_id, draft_id, rule_id, gmail_connection_id,
            state, rfc_message_id, sender, recipient, subject, body_text, attachment_manifest, payload_sha256,
            attempt_no, handoff_at, charge_window_start, charge_window_end, charge_zone, jitter_seconds)
        select user_id, application_id, draft_id, rule_id, gmail_connection_id,
            'in_flight', '<duplicate@example.test>', sender, recipient, subject, body_text,
            attachment_manifest, payload_sha256, 1, handoff_at, charge_window_start, charge_window_end,
            charge_zone, jitter_seconds
        from app.dispatches where id = dispatch_id;
        raise exception 'Second dispatch accepted for the same application';
    exception when unique_violation then
        null;
    end;

    begin
        update app.dispatches set subject = 'Changed' where id = dispatch_id;
        raise exception 'Sealed message changed';
    exception when check_violation then
        null;
    end;

    begin
        insert into app.thread_messages (user_id, application_id, dispatch_id, gmail_connection_id,
            gmail_message_id, gmail_thread_id, direction, sender, subject, provider_time, attachments,
            body_state, parse_state)
        values (owner_b, app_b, dispatch_id, mailbox_id, 'foreign', 'gmail-thread', 'inbound',
            'recruiter@example.test', 'Reply', now(), '[]', 'unavailable', 'skipped');
        raise exception 'Reply from a different mailbox owner was accepted';
    exception when foreign_key_violation then
        null;
    end;

    insert into app.thread_messages (user_id, application_id, dispatch_id, gmail_connection_id,
        gmail_message_id, gmail_thread_id, direction, sender, subject, body_text, provider_time,
        attachments, body_state, parse_state)
    values (owner_a, app_a, dispatch_id, mailbox_id, 'gmail-reply', 'gmail-thread', 'inbound',
        'recruiter@example.test', 'Reply', 'Send your portfolio', now(), '[]', 'complete', 'pending')
    returning id into message_id;

    insert into app.action_items (user_id, application_id, thread_message_id, item_key, kind, label, evidence_quote)
    values (owner_a, app_a, message_id, 'portfolio', 'next_step', 'Send portfolio', 'Send your portfolio');

    begin
        insert into app.action_items (user_id, application_id, thread_message_id, item_key, kind, label, evidence_quote)
        values (owner_a, app_a, message_id, 'portfolio', 'next_step', 'Duplicate task', 'Send your portfolio');
        raise exception 'Duplicate checklist evidence was accepted';
    exception when unique_violation then
        null;
    end;
end;
$$;

rollback;
