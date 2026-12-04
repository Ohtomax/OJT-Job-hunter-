begin;

-- These roles are capabilities. An operator grants them to separately provisioned logins.
create role ojt_api nologin;
create role ojt_oauth nologin;
create role ojt_cv nologin;
create role ojt_discovery nologin;
create role ojt_tailoring nologin;
create role ojt_dispatch nologin;
create role ojt_reconcile nologin;
create role ojt_mail_poll nologin;
create role ojt_reply nologin;
create role ojt_scheduler nologin;
create role ojt_queue_executor nologin;
create role ojt_storage_executor nologin;

revoke all on schema app from anon, authenticated;
grant usage on schema app to ojt_api, ojt_oauth, ojt_cv, ojt_discovery, ojt_tailoring,
    ojt_dispatch, ojt_reconcile, ojt_mail_poll, ojt_reply, ojt_scheduler,
    ojt_queue_executor, ojt_storage_executor;

create function app.candidate_subject()
returns uuid
language sql stable
set search_path = pg_catalog
as $$
    select nullif(current_setting('app.user_id', true), '')::uuid;
$$;

create function app.worker_handles(job_kind text)
returns boolean
language sql stable
set search_path = pg_catalog
as $$
    select case job_kind
        when 'parse_cv' then pg_has_role(session_user, 'ojt_cv', 'member')
        when 'discover' then pg_has_role(session_user, 'ojt_discovery', 'member')
        when 'evaluate' then pg_has_role(session_user, 'ojt_discovery', 'member')
        when 'tailor' then pg_has_role(session_user, 'ojt_tailoring', 'member')
        when 'render_letter' then pg_has_role(session_user, 'ojt_tailoring', 'member')
        when 'dispatch' then pg_has_role(session_user, 'ojt_dispatch', 'member')
        when 'reconcile' then pg_has_role(session_user, 'ojt_reconcile', 'member')
        when 'poll_thread' then pg_has_role(session_user, 'ojt_mail_poll', 'member')
        when 'extract_reply' then pg_has_role(session_user, 'ojt_reply', 'member')
        else false
    end;
$$;

create policy jobs_queue_executor on app.jobs to ojt_queue_executor using (true) with check (true);
grant select on app.jobs to ojt_queue_executor;
grant update (state, attempts, lease_token, lease_until, last_error_code, available_at, finished_at)
    on app.jobs to ojt_queue_executor;

-- The privileged queue functions can only be owned by this non-login capability.
grant ojt_queue_executor, ojt_storage_executor to current_user with admin option;
grant create on schema app to ojt_queue_executor, ojt_storage_executor;
alter function app.claim_job(text, integer) rename to claim_job_internal;
alter function app.lock_job(uuid, uuid) rename to lock_job_internal;
alter function app.renew_job(uuid, uuid, integer) rename to renew_job_internal;
alter function app.finish_job(uuid, uuid, text, timestamptz) rename to finish_job_internal;
alter function app.claim_job_internal(text, integer) owner to ojt_queue_executor;
alter function app.lock_job_internal(uuid, uuid) owner to ojt_queue_executor;
alter function app.renew_job_internal(uuid, uuid, integer) owner to ojt_queue_executor;
alter function app.finish_job_internal(uuid, uuid, text, timestamptz) owner to ojt_queue_executor;
alter function app.expire_exhausted_jobs() owner to ojt_queue_executor;
alter function app.expire_exhausted_jobs() security definer;
grant execute on function app.expire_exhausted_jobs() to ojt_scheduler;

create function app.attached_job()
returns app.jobs
language sql stable security definer
set search_path = pg_catalog
as $$
    select j.* from app.jobs j
    where j.id = nullif(current_setting('app.job_id', true), '')::uuid
        and j.lease_token = nullif(current_setting('app.lease_token', true), '')::uuid
        and j.state = 'running' and j.lease_until > statement_timestamp() and app.worker_handles(j.kind);
$$;

create function app.claim_job(requested_kind text, lease_seconds integer)
returns table (job_id uuid, user_id uuid, kind text, lease_token uuid, lease_until timestamptz, payload jsonb)
language sql security definer
set search_path = pg_catalog
as $$
    select * from app.claim_job_internal(
        case when app.worker_handles(requested_kind) then requested_kind end, lease_seconds
    );
$$;

create function app.lock_job(job_id uuid, claim_token uuid)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    select case when job_id = (app.attached_job()).id and claim_token = (app.attached_job()).lease_token
        then app.lock_job_internal(job_id, claim_token) else false end;
$$;

create function app.renew_job(job_id uuid, claim_token uuid, lease_seconds integer)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    select case when job_id = (app.attached_job()).id and claim_token = (app.attached_job()).lease_token
        then app.renew_job_internal(job_id, claim_token, lease_seconds) else false end;
$$;

create function app.finish_job(job_id uuid, claim_token uuid, error_code text, retry_at timestamptz)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    select case when job_id = (app.attached_job()).id and claim_token = (app.attached_job()).lease_token
        then app.finish_job_internal(job_id, claim_token, error_code, retry_at) else false end;
$$;

create function app.worker_subject(job_kinds text[])
returns uuid
language sql stable security definer
set search_path = pg_catalog
as $$
    select j.user_id from app.attached_job() j where j.kind = any(job_kinds);
$$;

create function app.discovery_cursor_in_scope(rule_id uuid, revision bigint, adapter_id text)
returns boolean
language sql stable security definer
set search_path = pg_catalog
as $$
    select exists (select from app.attached_job() j where j.kind = 'discover'
        and j.payload->>'rule_id' = rule_id::text and j.payload->>'rule_version' = revision::text
        and j.payload->>'adapter_id' = adapter_id);
$$;

alter function app.attached_job() owner to ojt_queue_executor;
alter function app.claim_job(text, integer) owner to ojt_queue_executor;
alter function app.lock_job(uuid, uuid) owner to ojt_queue_executor;
alter function app.renew_job(uuid, uuid, integer) owner to ojt_queue_executor;
alter function app.finish_job(uuid, uuid, text, timestamptz) owner to ojt_queue_executor;
alter function app.worker_subject(text[]) owner to ojt_queue_executor;
alter function app.discovery_cursor_in_scope(uuid, bigint, text) owner to ojt_queue_executor;

revoke execute on function app.candidate_subject(), app.worker_handles(text), app.attached_job(),
    app.claim_job(text, integer), app.lock_job(uuid, uuid), app.renew_job(uuid, uuid, integer),
    app.finish_job(uuid, uuid, text, timestamptz), app.worker_subject(text[]),
    app.discovery_cursor_in_scope(uuid, bigint, text) from public;
grant execute on function app.worker_handles(text) to ojt_queue_executor;
grant execute on function app.candidate_subject() to ojt_api, ojt_oauth;
grant execute on function app.claim_job(text, integer), app.lock_job(uuid, uuid),
    app.renew_job(uuid, uuid, integer), app.finish_job(uuid, uuid, text, timestamptz),
    app.worker_subject(text[]) to ojt_cv, ojt_discovery, ojt_tailoring, ojt_dispatch,
    ojt_reconcile, ojt_mail_poll, ojt_reply;
grant execute on function app.discovery_cursor_in_scope(uuid, bigint, text) to ojt_discovery;

-- API reads are column-scoped. Candidate mutations are exposed through bounded domain routines.
grant select (user_id, full_name, time_zone, daily_email_cap, active_cv_version_id, version)
    on app.profiles to ojt_api;
grant select (id, user_id, original_filename, media_type, byte_size, sha256, parse_state, structured_cv,
    failure_code, created_at) on app.cv_versions to ojt_api;
grant select (id, user_id, name, enabled, mode, target_titles, required_keywords, excluded_keywords,
    locations, work_modes, min_match_score, daily_email_cap, version, created_at) on app.rules to ojt_api;
grant select (id, user_id, company, title, first_seen_at) on app.opportunities to ojt_api;
grant select (id, user_id, opportunity_id, platform, listing_url, company, title, description, location,
    work_mode, application_method, recruiter_email, portal_url, subject_template, cover_letter_required, last_seen_at)
    on app.listing_sources to ojt_api;
grant select (id, user_id, opportunity_id, rule_id, cv_version_id, selected_source_id, match_score,
    workflow, derived_status, status_override, current_draft_id, applied_at, hold_reason, version, created_at)
    on app.applications to ojt_api;
grant select (id, user_id, application_id, revision, cv_version_id, source_id, recipient, subject, body_text,
    cover_letter_text, portal_answers, claim_citations, review_flags, letter_filename, letter_sha256,
    letter_size, created_at) on app.drafts to ojt_api;
grant select (id, user_id, state, mailbox_email, connected_at, disconnected_at, last_sync_at)
    on app.gmail_connections to ojt_api, ojt_oauth;
create policy oauth_read_owned on app.gmail_connections for select to ojt_oauth
    using (user_id = (select app.candidate_subject()));
grant select (id, user_id, application_id, draft_id, state, sender, recipient, subject, body_text,
    cover_letter_text, gmail_message_id, gmail_thread_id, accepted_at, sync_status, last_sync_at)
    on app.dispatches to ojt_api;
grant select (id, user_id, application_id, gmail_message_id, direction, sender, recipients, subject,
    provider_time, attachments, body_state, body_text) on app.thread_messages to ojt_api;
grant select (id, user_id, application_id, thread_message_id, kind, label, evidence_quote, due_text,
    due_at, done, version) on app.action_items to ojt_api;

do $$
declare
    relation text;
begin
    foreach relation in array array[
        'profiles', 'cv_versions', 'rules', 'opportunities', 'listing_sources', 'applications',
        'drafts', 'gmail_connections', 'dispatches', 'thread_messages', 'action_items'
    ] loop
        execute format('create policy api_read_owned on app.%I for select to ojt_api
            using (user_id = (select app.candidate_subject()))', relation);
    end loop;
end;
$$;

-- Each workload can read only data it uses within a live lease of the expected kind.
grant select on app.cv_versions to ojt_cv, ojt_tailoring, ojt_dispatch;
create policy leased_cv_read on app.cv_versions for select to ojt_cv, ojt_tailoring, ojt_dispatch
    using (user_id = (select app.worker_subject(array['parse_cv','tailor','render_letter','dispatch'])));

grant select on app.discovery_cursors, app.rules, app.opportunities, app.listing_sources to ojt_discovery;
create policy leased_cursor_read on app.discovery_cursors for select to ojt_discovery
    using (user_id = (select app.worker_subject(array['discover']))
        and app.discovery_cursor_in_scope(rule_id, rule_version, adapter_id));
create policy leased_discovery_rules on app.rules for select to ojt_discovery
    using (user_id = (select app.worker_subject(array['discover','evaluate'])));
create policy leased_discovery_opportunities on app.opportunities for select to ojt_discovery
    using (user_id = (select app.worker_subject(array['discover','evaluate'])));
create policy leased_discovery_sources on app.listing_sources for select to ojt_discovery
    using (user_id = (select app.worker_subject(array['discover','evaluate'])));

grant select on app.applications, app.drafts to ojt_tailoring, ojt_dispatch;
create policy leased_application_inputs on app.applications for select to ojt_tailoring, ojt_dispatch
    using (user_id = (select app.worker_subject(array['tailor','render_letter','dispatch'])));
create policy leased_draft_inputs on app.drafts for select to ojt_tailoring, ojt_dispatch
    using (user_id = (select app.worker_subject(array['tailor','render_letter','dispatch'])));

grant select on app.dispatches to ojt_dispatch, ojt_reconcile, ojt_mail_poll;
create policy leased_dispatches on app.dispatches for select to ojt_dispatch, ojt_reconcile, ojt_mail_poll
    using (user_id = (select app.worker_subject(array['dispatch','reconcile','poll_thread'])));
grant select on app.thread_messages, app.action_items to ojt_reply;
create policy leased_reply_messages on app.thread_messages for select to ojt_reply
    using (user_id = (select app.worker_subject(array['extract_reply'])) and direction = 'inbound');
create policy leased_reply_actions on app.action_items for select to ojt_reply
    using (user_id = (select app.worker_subject(array['extract_reply'])));

-- Only mail capabilities may read an encrypted envelope within their own scope.
grant select on app.gmail_connections to ojt_dispatch, ojt_reconcile, ojt_mail_poll;
create policy leased_mail_envelope on app.gmail_connections for select to ojt_dispatch, ojt_reconcile, ojt_mail_poll
    using (state = 'connected' and user_id = (select app.worker_subject(array['dispatch','reconcile','poll_thread'])));

create table app.storage_grants (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles (user_id) on delete restrict,
    created_at timestamptz not null default now(),
    service_auth_uid uuid not null references auth.users (id) on delete restrict,
    bucket_id text not null check (bucket_id = 'candidate-files'),
    object_key text not null check (split_part(object_key, '/', 1) = user_id::text),
    operation text not null check (operation in ('read','create','delete')),
    job_id uuid,
    lease_token uuid,
    expires_at timestamptz not null check (expires_at > created_at and expires_at <= created_at + interval '5 minutes'),
    unique (user_id, id),
    foreign key (user_id, job_id) references app.jobs (user_id, id) on delete restrict,
    check ((job_id is null) = (lease_token is null))
);
create index storage_grants_exact_idx
    on app.storage_grants (service_auth_uid, bucket_id, object_key, operation, expires_at);
create index storage_grants_owner_job_idx on app.storage_grants (user_id, job_id);
create index storage_grants_expiry_idx on app.storage_grants (expires_at);
alter table app.storage_grants enable row level security;
alter table app.storage_grants force row level security;
grant select on app.storage_grants to ojt_storage_executor;
grant select (user_id, id, state, lease_token, lease_until) on app.jobs to ojt_storage_executor;
create policy storage_executor_grant_lookup on app.storage_grants for select to ojt_storage_executor using (true);
create policy storage_executor_lease_lookup on app.jobs for select to ojt_storage_executor using (true);

revoke create on schema app from ojt_queue_executor, ojt_storage_executor;
revoke ojt_queue_executor, ojt_storage_executor from current_user;

commit;
