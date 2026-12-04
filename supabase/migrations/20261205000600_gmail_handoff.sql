begin;

grant ojt_dispatch_executor, ojt_queue_executor to current_user with admin option;
grant create on schema app to ojt_dispatch_executor, ojt_queue_executor;
grant update (applied_at, derived_status) on app.applications to ojt_dispatch_executor;
grant update (gmail_message_id, gmail_thread_id, accepted_at, rejection_history) on app.dispatches to ojt_dispatch_executor;
grant select (full_name) on app.profiles to ojt_dispatch_executor;
grant select (title, description) on app.listing_sources to ojt_dispatch_executor;
grant select (updated_at) on app.gmail_connections to ojt_dispatch_executor;
grant insert on app.storage_grants, app.jobs to ojt_dispatch_executor;
create policy dispatch_executor_reads_files on app.storage_grants for insert to ojt_dispatch_executor
    with check (user_id = (select app.worker_subject(array['dispatch'])) and job_id is not null and operation = 'read');
create policy dispatch_executor_follow_on_jobs on app.jobs for insert to ojt_dispatch_executor
    with check (user_id = (select app.worker_subject(array['dispatch'])) and kind in ('poll_thread','reconcile'));

alter policy dispatch_executor_locks on app.gmail_connections
    with check (user_id = (select app.worker_subject(array['dispatch'])) and state = 'reauth_required');

create function app.retry_dispatch_job(reason text, next_check timestamptz, next_version bigint)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with moved as (
        update app.jobs j set state='pending', available_at=greatest(next_check,clock_timestamp()),
            lease_token=null, lease_until=null, last_error_code=reason,
            payload=j.payload || jsonb_build_object('application_version', next_version)
        from app.attached_job() lease
        where j.id=lease.id and j.lease_token=lease.lease_token and j.lease_until>clock_timestamp()
            and lease.kind='dispatch' and reason in ('gmail_rate_limited','gmail_auth_rejected','dispatch_preflight_unavailable')
            and next_check is not null and next_version > 0 and j.attempts < j.max_attempts
        returning j.id
    ) select exists (select from moved);
$$;
alter function app.retry_dispatch_job(text, timestamptz, bigint) owner to ojt_queue_executor;
create function app.bind_dispatch_claim(delivery_id uuid, attempt integer)
returns boolean
language sql security definer
set search_path = pg_catalog
as $$
    with bound as (
        update app.jobs j set payload=j.payload || jsonb_build_object('handoff_id',delivery_id,
            'handoff_attempt',attempt,'handoff_claim',lease.lease_token)
        from app.attached_job() lease where j.id=lease.id and j.lease_token=lease.lease_token
            and j.lease_until>clock_timestamp() and lease.kind='dispatch' and attempt>0
        returning j.id
    ) select exists (select from bound);
$$;
alter function app.bind_dispatch_claim(uuid,integer) owner to ojt_queue_executor;
revoke execute on function app.bind_dispatch_claim(uuid,integer) from public;
grant execute on function app.bind_dispatch_claim(uuid,integer) to ojt_dispatch;
revoke execute on function app.retry_dispatch_job(text, timestamptz, bigint) from public;
grant execute on function app.retry_dispatch_job(text, timestamptz, bigint) to ojt_dispatch_executor;
revoke create on schema app from ojt_queue_executor;
revoke ojt_queue_executor from current_user;

create function app.finish_dispatch(delivery_id uuid, attempt integer, outcome text, gmail_message text, gmail_thread text,
    reason text, retry_seconds integer)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    sealed app.dispatches;
    moment timestamptz := clock_timestamp();
    next_version bigint;
begin
    if lease.kind is distinct from 'dispatch' or not app.lock_job(lease.id, lease.lease_token) then return false; end if;
    if outcome in ('accepted','nonaccepted') and (lease.payload->>'handoff_id',lease.payload->>'handoff_attempt',lease.payload->>'handoff_claim')
        is distinct from (delivery_id::text,attempt::text,lease.lease_token::text) then return false; end if;
    select a.* into application from app.applications a where a.user_id=lease.user_id
        and a.id=(lease.payload->>'application_id')::uuid for update;
    if application.workflow is distinct from 'sending' then return false; end if;
    select d.* into sealed from app.dispatches d where d.user_id=lease.user_id and d.application_id=application.id
        and d.id=delivery_id and d.state='in_flight' and d.attempt_no=attempt for update;
    if not found then return false; end if;

    if outcome='accepted' and gmail_message ~ '^[[:graph:]]{1,255}$' and gmail_thread ~ '^[[:graph:]]{1,255}$' then
        update app.dispatches d set state='accepted',gmail_message_id=gmail_message,gmail_thread_id=gmail_thread,
            accepted_at=moment,last_error_code=null where d.id=sealed.id;
        update app.applications a set workflow='sent',derived_status='applied',applied_at=moment,hold_reason=null
        where a.id=application.id and a.user_id=lease.user_id;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values (lease.user_id,'poll_thread',concat(sealed.id,':initial'),jsonb_build_object('dispatch_id',sealed.id,
            'application_id',application.id,'gmail_connection_id',sealed.gmail_connection_id,'gmail_thread_id',gmail_thread),
            moment,5);
    elsif outcome='nonaccepted' and reason in ('gmail_rate_limited','gmail_auth_rejected','gmail_bad_request') then
        update app.dispatches d set state='nonaccepted',last_error_code=reason,
            rejection_history=d.rejection_history || jsonb_build_array(jsonb_build_object('attempt_no',attempt,
                'rejected_at',moment,'handoff_at',sealed.handoff_at,'charge_window_start',sealed.charge_window_start,
                'charge_window_end',sealed.charge_window_end,'charge_zone',sealed.charge_zone,'reason',reason))
        where d.id=sealed.id;
        if reason='gmail_auth_rejected' then
            update app.gmail_connections c set state='reauth_required' where c.user_id=lease.user_id and c.id=sealed.gmail_connection_id
                and c.state='connected' and c.updated_at<=sealed.handoff_at;
        end if;
        if reason in ('gmail_rate_limited','gmail_auth_rejected') and lease.attempts < lease.max_attempts then
            update app.applications a set workflow='queued',hold_reason=case when reason='gmail_auth_rejected' then 'gmail_reauth' else reason end
                where a.id=application.id and a.user_id=lease.user_id returning version into next_version;
            if not app.retry_dispatch_job(reason, moment + make_interval(secs=>least(86400,greatest(60,retry_seconds))), next_version) then
                raise serialization_failure using message='Dispatch lease changed';
            end if;
            return true;
        end if;
        update app.applications a set workflow='needs_review',hold_reason=reason where a.id=application.id and a.user_id=lease.user_id;
    else
        update app.dispatches d set state='unknown',last_error_code='delivery_unknown' where d.id=sealed.id;
        update app.applications a set workflow='delivery_unknown',hold_reason='delivery_unknown'
        where a.id=application.id and a.user_id=lease.user_id;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values (lease.user_id,'reconcile',concat(sealed.id,':',sealed.attempt_no),jsonb_build_object('dispatch_id',sealed.id,
            'application_id',application.id,'gmail_connection_id',sealed.gmail_connection_id,'attempt_no',sealed.attempt_no),
            moment,5);
    end if;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then raise serialization_failure using message='Dispatch lease changed'; end if;
    return true;
end;
$$;

create function app.defer_unready_dispatch(reason text, expected_mailbox uuid, mailbox_revision bigint)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    prior app.dispatches;
    next_version bigint;
begin
    if lease.kind is distinct from 'dispatch' or not app.lock_job(lease.id,lease.lease_token)
        or reason not in ('gmail_reauth','artifact_unavailable','review_unresolved','sandbox_recipient_blocked','dispatch_preflight_unavailable')
        then return false; end if;
    select a.* into application from app.applications a where a.user_id=lease.user_id
        and a.id=(lease.payload->>'application_id')::uuid for update;
    select d.* into prior from app.dispatches d where d.user_id=lease.user_id and d.application_id=application.id;
    if application.workflow='sending' and prior.state='in_flight' and prior.draft_id=(lease.payload->>'draft_id')::uuid then
        return app.finish_dispatch(prior.id,prior.attempt_no,'unknown',null,null,null,null);
    end if;
    if application.workflow is distinct from 'queued' or application.version is distinct from (lease.payload->>'application_version')::bigint then
        return app.finish_job(lease.id,lease.lease_token,null,null);
    end if;

    if reason='gmail_reauth' then
        if expected_mailbox is not null then
            update app.gmail_connections c set state='reauth_required' where c.user_id=lease.user_id and c.id=expected_mailbox
                and c.version=mailbox_revision and c.state='connected';
        end if;
        update app.applications a set hold_reason=reason where a.id=application.id and a.user_id=lease.user_id
            and a.hold_reason is distinct from reason returning version into next_version;
        return app.defer_dispatch_admission(reason,clock_timestamp()+interval '2 minutes',coalesce(next_version,application.version));
    end if;
    if reason='dispatch_preflight_unavailable' and lease.attempts < lease.max_attempts then
        update app.applications a set hold_reason=reason where a.id=application.id and a.user_id=lease.user_id
            and a.hold_reason is distinct from reason returning version into next_version;
        return app.retry_dispatch_job(reason, clock_timestamp()+make_interval(secs=>least(300,5*power(2,lease.attempts)+random()*5)),
            coalesce(next_version,application.version));
    end if;
    update app.applications a set workflow='needs_review',approved_draft_id=null,
        hold_reason=case when prior.state='nonaccepted' then 'sealed_payload_changed' else reason end
    where a.id=application.id and a.user_id=lease.user_id;
    return app.finish_job(lease.id,lease.lease_token,null,null);
end;
$$;

create function app.open_dispatch(storage_subject uuid)
returns jsonb
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application app.applications;
    packet app.drafts;
    prior app.dispatches;
    mailbox record;
    posting record;
    candidate_name text;
    manifest jsonb;
    file jsonb;
begin
    if lease.kind is distinct from 'dispatch' or not app.lock_job(lease.id,lease.lease_token) then return null; end if;
    select a.* into application from app.applications a where a.user_id=lease.user_id
        and a.id=(lease.payload->>'application_id')::uuid;
    if application.workflow='sending' then
        select d.* into prior from app.dispatches d where d.user_id=lease.user_id and d.application_id=application.id
            and d.state='in_flight' and d.draft_id=(lease.payload->>'draft_id')::uuid;
        if found then perform app.finish_dispatch(prior.id,prior.attempt_no,'unknown',null,null,null,null); end if;
        return null;
    end if;
    if application.workflow is distinct from 'queued' or application.version is distinct from (lease.payload->>'application_version')::bigint
        or application.current_draft_id is distinct from (lease.payload->>'draft_id')::uuid then
        perform app.finish_job(lease.id,lease.lease_token,null,null);
        return null;
    end if;
    select c.id,c.version,c.mailbox_email into mailbox from app.gmail_connections c where c.user_id=lease.user_id and c.state='connected'
        and 'https://www.googleapis.com/auth/gmail.send'=any(c.scopes)
        and (lease.payload->>'gmail_connection_id' is null or c.id=(lease.payload->>'gmail_connection_id')::uuid);
    if not found then perform app.defer_unready_dispatch('gmail_reauth',null,null); return null; end if;
    select d.* into packet from app.drafts d where d.user_id=lease.user_id and d.application_id=application.id and d.id=application.current_draft_id;
    select s.title,s.description,s.subject_template,s.recruiter_email,s.cover_letter_required,s.instructions into posting
        from app.listing_sources s where s.user_id=lease.user_id and s.id=application.selected_source_id and s.opportunity_id=application.opportunity_id;
    select p.full_name into candidate_name from app.profiles p where p.user_id=lease.user_id;
    manifest := app.dispatch_artifacts(lease.user_id,packet.id);
    if manifest is null then perform app.defer_unready_dispatch('artifact_unavailable',null,null); return null; end if;

    for file in select jsonb_array_elements(manifest) loop
        insert into app.storage_grants(user_id,service_auth_uid,bucket_id,object_key,operation,job_id,lease_token,expires_at)
        values(lease.user_id,storage_subject,'candidate-files',file->>'object_key','read',lease.id,lease.lease_token,
            least(lease.lease_until,clock_timestamp()+interval '90 seconds'));
    end loop;
    return jsonb_build_object('user_id',lease.user_id,'application_id',application.id,'draft_id',packet.id,
        'mailbox_id',mailbox.id,'mailbox_version',mailbox.version::text,'sender',mailbox.mailbox_email,
        'recipient',packet.recipient,'subject',packet.subject,'body',packet.body_text,'letter',packet.cover_letter_text,
        'draft_created_at',packet.created_at,'full_name',candidate_name,'posting',to_jsonb(posting),'artifacts',manifest,
        'rfc_message_id',concat('<ojt-',application.id,'@applications.ojt-job-hunter.invalid>'));
end;
$$;

alter function app.finish_dispatch(uuid,integer,text,text,text,text,integer) owner to ojt_dispatch_executor;
alter function app.defer_unready_dispatch(text,uuid,bigint) owner to ojt_dispatch_executor;
alter function app.open_dispatch(uuid) owner to ojt_dispatch_executor;
revoke execute on function app.finish_dispatch(uuid,integer,text,text,text,text,integer),
    app.defer_unready_dispatch(text,uuid,bigint), app.open_dispatch(uuid) from public;
grant execute on function app.finish_dispatch(uuid,integer,text,text,text,text,integer),
    app.defer_unready_dispatch(text,uuid,bigint), app.open_dispatch(uuid) to ojt_dispatch;
revoke create on schema app from ojt_dispatch_executor;
revoke ojt_dispatch_executor from current_user;

commit;
