begin;

create table app.documents (
    user_id uuid not null references app.profiles(user_id) on delete restrict,
    id uuid not null,
    application_id uuid,
    category text not null check (category in (
        'application_form', 'letter_of_intent', 'endorsement_letter', 'ojt_acceptance', 'training_agreement',
        'work_extension_waiver', 'dtr', 'weekly_journal', 'evaluation_form', 'ojt_log_sheet'
    )),
    purpose text not null check (purpose in ('template', 'submission')),
    original_filename text not null check (length(btrim(original_filename)) between 1 and 180
        and original_filename !~ '[[:cntrl:]/]' and strpos(original_filename, chr(92)) = 0),
    media_type text not null check (media_type in (
        'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    )),
    byte_size bigint not null check (byte_size between 1 and 10485760),
    object_key text not null unique,
    sha256 bytea not null check (octet_length(sha256) = 32),
    request_digest bytea not null check (octet_length(request_digest) = 32),
    status text not null default 'uploaded' check (status in ('uploaded', 'checking', 'ready', 'failed')),
    failure_code text check (failure_code in ('encrypted_file', 'unsafe_document', 'inspection_failed', 'inspection_unavailable')),
    created_at timestamptz not null default now(),
    check_started_at timestamptz,
    check_finished_at timestamptz,
    primary key (user_id, id),
    foreign key (user_id, application_id) references app.applications(user_id, id) on delete restrict,
    check (object_key ~ ('^' || user_id::text || '/documents/' || id::text
        || '/[a-f0-9-]{36}/original[.]' || case media_type when 'application/pdf' then 'pdf' else 'docx' end || '$')),
    check ((status = 'failed') = (failure_code is not null)),
    check ((status in ('ready', 'failed')) = (check_finished_at is not null)),
    check (status not in ('checking', 'ready') or check_started_at is not null)
);

create index documents_library_idx on app.documents (user_id, created_at desc, id desc);
create index documents_selection_idx on app.documents (user_id, category, purpose, status, application_id);
create index documents_application_idx on app.documents (user_id, application_id) where application_id is not null;

alter table app.drafts
    add column document_review_required boolean not null default false,
    add column document_requirements jsonb not null default '[]'::jsonb,
    add constraint draft_document_requirements check (
        case when jsonb_typeof(document_requirements) = 'array' then
            jsonb_array_length(document_requirements) <= 30
            and (document_review_required or jsonb_array_length(document_requirements) = 0)
        else false end
    );

create table app.draft_documents (
    user_id uuid not null,
    application_id uuid not null,
    draft_id uuid not null,
    document_id uuid not null,
    position smallint not null check (position between 0 and 9),
    requirement_id text check (length(requirement_id) between 1 and 100),
    selected_by text not null check (selected_by in ('ai', 'candidate')),
    selection_reason text not null check (length(btrim(selection_reason)) between 1 and 500),
    primary key (user_id, draft_id, document_id),
    foreign key (user_id, application_id, draft_id) references app.drafts(user_id, application_id, id) on delete restrict,
    foreign key (user_id, document_id) references app.documents(user_id, id) on delete restrict,
    unique (user_id, draft_id, position),
    unique (user_id, draft_id, requirement_id),
    check (selected_by <> 'ai' or requirement_id is not null)
);

create index draft_documents_parent_idx on app.draft_documents (user_id, application_id, draft_id);
create index draft_documents_file_idx on app.draft_documents (user_id, document_id);

alter table app.documents enable row level security;
alter table app.documents force row level security;
alter table app.draft_documents enable row level security;
alter table app.draft_documents force row level security;

grant select (id, user_id, application_id, category, purpose, original_filename, media_type,
    byte_size, sha256, status, failure_code, created_at) on app.documents to ojt_api;
grant select on app.draft_documents to ojt_api;
grant select (document_review_required, document_requirements) on app.drafts to ojt_api;
create policy document_owner_read on app.documents for select to ojt_api
    using (user_id = (select app.candidate_subject()));
create policy draft_document_owner_read on app.draft_documents for select to ojt_api
    using (user_id = (select app.candidate_subject()));

create function app.validate_draft_document()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
declare
    category text;
    requirements jsonb;
begin
    select d.category into category from app.documents d
    where d.user_id = new.user_id and d.id = new.document_id
        and d.status = 'ready' and d.purpose = 'submission'
        and (d.application_id is null or d.application_id = new.application_id);
    if not found then raise check_violation using message = 'Document is not eligible for this draft'; end if;

    select d.document_requirements into requirements from app.drafts d
    where d.user_id = new.user_id and d.application_id = new.application_id and d.id = new.draft_id
        and d.document_review_required;
    if not found then raise check_violation using message = 'Document attachments require review'; end if;
    if new.requirement_id is not null and not exists (
        select from jsonb_array_elements(requirements) r
        where r->>'id' = new.requirement_id
            and (r->>'category' = category or (r->>'category' is null and new.selected_by = 'candidate'))
    ) then raise check_violation using message = 'Document does not match the draft requirement'; end if;
    return new;
end;
$$;
revoke execute on function app.validate_draft_document() from public;
create trigger validate_draft_document before insert on app.draft_documents
    for each row execute function app.validate_draft_document();

create role ojt_document_check nologin;
create role ojt_document_upload_executor nologin;
create role ojt_document_check_executor nologin;
grant ojt_document_upload_executor, ojt_document_check_executor to current_user with admin option;
grant usage on schema app to ojt_document_check, ojt_document_upload_executor, ojt_document_check_executor;
grant create on schema app to ojt_document_upload_executor, ojt_document_check_executor;
grant execute on function app.candidate_subject() to ojt_document_upload_executor;
grant execute on function app.attached_job(), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz) to ojt_document_check_executor;
grant execute on function app.claim_job(text, integer), app.renew_job(uuid, uuid, integer) to ojt_document_check;

alter table app.jobs drop constraint jobs_kind_check;
alter table app.jobs add constraint jobs_kind_check check (kind in (
    'parse_cv', 'discover', 'evaluate', 'tailor', 'render_letter', 'dispatch',
    'reconcile', 'poll_thread', 'extract_reply', 'check_document'
));

create or replace function app.worker_handles(job_kind text)
returns boolean
language sql stable
set search_path = pg_catalog
as $$
    select case job_kind
        when 'check_document' then pg_has_role(session_user, 'ojt_document_check', 'member')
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

grant select (user_id, id) on app.applications to ojt_document_upload_executor;
grant select, insert on app.documents to ojt_document_upload_executor;
grant insert on app.jobs to ojt_document_upload_executor;
grant select, insert on app.storage_grants to ojt_document_upload_executor;
grant update (expires_at) on app.storage_grants to ojt_document_upload_executor;
create policy document_application_owner on app.applications for select to ojt_document_upload_executor
    using (user_id = (select app.candidate_subject()));
create policy document_upload_owner on app.documents to ojt_document_upload_executor
    using (user_id = (select app.candidate_subject()))
    with check (user_id = (select app.candidate_subject()));
create policy document_check_enqueue on app.jobs for insert to ojt_document_upload_executor
    with check (user_id = (select app.candidate_subject()) and kind = 'check_document');
create policy document_upload_grants on app.storage_grants to ojt_document_upload_executor
    using (user_id = (select app.candidate_subject()) and job_id is null
        and split_part(object_key, '/', 2) = 'documents')
    with check (user_id = (select app.candidate_subject()) and job_id is null
        and split_part(object_key, '/', 2) = 'documents');

create function app.document_upload_digest(document_id uuid)
returns bytea
language sql stable security definer
set search_path = pg_catalog
as $$
    select d.request_digest from app.documents d where d.user_id = app.candidate_subject() and d.id = document_id;
$$;

create function app.prepare_document_upload(document_id uuid, attempt_id uuid, storage_subject uuid,
    extension text, restricted_application uuid)
returns text
language sql security definer
set search_path = pg_catalog
as $$
    insert into app.storage_grants (id, user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    select attempt_id, app.candidate_subject(), storage_subject, 'candidate-files',
        app.candidate_subject()::text || '/documents/' || document_id || '/' || attempt_id || '/original.' || extension,
        'create', now() + interval '5 minutes'
    where extension in ('pdf', 'docx') and app.candidate_subject() is not null
        and (restricted_application is null or exists (
            select from app.applications a where a.user_id = app.candidate_subject() and a.id = restricted_application
        ))
    returning object_key;
$$;

create function app.finalize_document_upload(document_id uuid, attempt_id uuid, form_category text, file_purpose text,
    restricted_application uuid, filename text, mime text, size_bytes bigint, file_digest bytea, upload_digest bytea)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    path text;
    existing_digest bytea;
begin
    if restricted_application is not null and not exists (
        select from app.applications a where a.user_id = candidate and a.id = restricted_application
    ) then return 'missing'; end if;

    select g.object_key into path from app.storage_grants g
    where g.id = attempt_id and g.user_id = candidate and g.operation = 'create'
        and g.expires_at > clock_timestamp()
        and g.object_key = candidate::text || '/documents/' || document_id || '/' || attempt_id || '/'
            || case mime when 'application/pdf' then 'original.pdf'
                when 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' then 'original.docx' end
    for update;
    if not found then return 'reservation_unavailable'; end if;

    insert into app.documents (user_id, id, application_id, category, purpose, original_filename,
        media_type, byte_size, object_key, sha256, request_digest)
    values (candidate, document_id, restricted_application, form_category, file_purpose, filename,
        mime, size_bytes, path, file_digest, upload_digest)
    on conflict (user_id, id) do nothing;
    if not found then
        select d.request_digest into existing_digest from app.documents d where d.user_id = candidate and d.id = document_id;
        return case when existing_digest = upload_digest then 'replay' else 'conflict' end;
    end if;

    insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values (candidate, 'check_document', document_id::text, jsonb_build_object('document_id', document_id), now(), 3);
    return 'created';
end;
$$;

create function app.authorize_document_download(document_id uuid, storage_subject uuid)
returns table (object_key text, byte_size bigint, sha256 bytea, status text)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    document app.documents;
begin
    select d.* into document from app.documents d where d.user_id = app.candidate_subject() and d.id = document_id;
    if not found then return; end if;
    if document.status <> 'ready' then
        return query select null::text, null::bigint, null::bytea, document.status;
        return;
    end if;
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation, expires_at)
    values (document.user_id, storage_subject, 'candidate-files', document.object_key, 'read', now() + interval '2 minutes');
    return query select document.object_key, document.byte_size, document.sha256, document.status;
end;
$$;

grant select on app.documents to ojt_document_check_executor;
grant update (status, failure_code, check_started_at, check_finished_at) on app.documents to ojt_document_check_executor;
grant insert on app.storage_grants to ojt_document_check_executor;
create policy document_check_assigned on app.documents to ojt_document_check_executor
    using (user_id = (select (app.attached_job()).user_id)
        and (select (app.attached_job()).kind) = 'check_document'
        and id::text = (select (app.attached_job()).payload->>'document_id'));
create policy document_check_read_grant on app.storage_grants for insert to ojt_document_check_executor
    with check (user_id = (select (app.attached_job()).user_id)
        and (select (app.attached_job()).kind) = 'check_document'
        and job_id = (select (app.attached_job()).id) and lease_token = (select (app.attached_job()).lease_token)
        and operation = 'read' and split_part(object_key, '/', 2) = 'documents'
        and split_part(object_key, '/', 3) = (select (app.attached_job()).payload->>'document_id'));

create function app.open_document_check(storage_subject uuid)
returns table (id uuid, object_key text, media_type text, byte_size bigint, sha256 bytea)
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    document app.documents;
begin
    if lease.id is null or lease.kind <> 'check_document' or not app.lock_job(lease.id, lease.lease_token) then return; end if;
    update app.documents d set status = 'checking', check_started_at = clock_timestamp()
        where d.user_id = lease.user_id and d.id::text = lease.payload->>'document_id'
            and d.status in ('uploaded', 'checking')
        returning d.* into document;
    if not found then
        perform app.finish_job(lease.id, lease.lease_token, 'inspection_failed', null);
        return;
    end if;
    insert into app.storage_grants (user_id, service_auth_uid, bucket_id, object_key, operation,
        job_id, lease_token, expires_at)
    values (lease.user_id, storage_subject, 'candidate-files', document.object_key, 'read',
        lease.id, lease.lease_token, least(lease.lease_until, now() + interval '2 minutes'));
    return query select document.id, document.object_key, document.media_type, document.byte_size, document.sha256;
end;
$$;

create function app.complete_document_check(document_id uuid, failure text, retry boolean default false)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    retry_at timestamptz;
begin
    if lease.id is null or lease.kind <> 'check_document'
        or lease.payload->>'document_id' is distinct from document_id::text
        or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if retry and failure = 'inspection_unavailable' and lease.attempts < lease.max_attempts then
        retry_at := clock_timestamp() + make_interval(secs => power(2, lease.attempts) + random());
    else
        update app.documents d set status = case when failure is null then 'ready' else 'failed' end,
            failure_code = failure, check_finished_at = clock_timestamp()
        where d.user_id = lease.user_id and d.id = document_id and d.status = 'checking';
        if not found then return false; end if;
    end if;
    if not app.finish_job(lease.id, lease.lease_token, failure, retry_at) then
        raise invalid_parameter_value using message = 'Document check lease changed';
    end if;
    return true;
end;
$$;

-- Surface a terminal failure even if a worker dies on its last attempt.
grant update (status, failure_code, check_finished_at) on app.documents to ojt_queue_executor;
grant select (user_id, id, status) on app.documents to ojt_queue_executor;
create policy expired_document_checks on app.documents to ojt_queue_executor
    using (exists (select from app.jobs j where j.user_id = documents.user_id and j.kind = 'check_document'
        and j.payload->>'document_id' = documents.id::text and j.state = 'dead' and j.last_error_code = 'lease_expired'));

create function app.fail_expired_document_check()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
    update app.documents d set status = 'failed', failure_code = 'inspection_unavailable',
        check_finished_at = clock_timestamp()
    where d.user_id = new.user_id and d.id::text = new.payload->>'document_id' and d.status in ('uploaded', 'checking');
    return null;
end;
$$;
revoke execute on function app.fail_expired_document_check() from public;
create trigger fail_expired_document_check after update of state on app.jobs
    for each row when (new.kind = 'check_document' and new.state = 'dead' and new.last_error_code = 'lease_expired')
    execute function app.fail_expired_document_check();

alter function app.document_upload_digest(uuid) owner to ojt_document_upload_executor;
alter function app.prepare_document_upload(uuid, uuid, uuid, text, uuid) owner to ojt_document_upload_executor;
alter function app.finalize_document_upload(uuid, uuid, text, text, uuid, text, text, bigint, bytea, bytea)
    owner to ojt_document_upload_executor;
alter function app.authorize_document_download(uuid, uuid) owner to ojt_document_upload_executor;
alter function app.open_document_check(uuid) owner to ojt_document_check_executor;
alter function app.complete_document_check(uuid, text, boolean) owner to ojt_document_check_executor;

revoke execute on function app.document_upload_digest(uuid), app.prepare_document_upload(uuid, uuid, uuid, text, uuid),
    app.finalize_document_upload(uuid, uuid, text, text, uuid, text, text, bigint, bytea, bytea),
    app.authorize_document_download(uuid, uuid), app.open_document_check(uuid),
    app.complete_document_check(uuid, text, boolean) from public;
grant execute on function app.document_upload_digest(uuid), app.prepare_document_upload(uuid, uuid, uuid, text, uuid),
    app.finalize_document_upload(uuid, uuid, text, text, uuid, text, text, bigint, bytea, bytea),
    app.authorize_document_download(uuid, uuid) to ojt_api;
grant execute on function app.open_document_check(uuid), app.complete_document_check(uuid, text, boolean) to ojt_document_check;
revoke create on schema app from ojt_document_upload_executor, ojt_document_check_executor;
revoke ojt_document_upload_executor, ojt_document_check_executor from current_user;

commit;
