begin;

create role ojt_delivery_recovery nologin;
create role ojt_reconcile_executor nologin;
grant ojt_delivery_recovery, ojt_reconcile_executor to current_user with admin option;
grant usage, create on schema app to ojt_delivery_recovery, ojt_reconcile_executor;
grant select on app.jobs to ojt_delivery_recovery;
grant select (user_id,id,workflow) on app.applications to ojt_delivery_recovery;
grant select (id,user_id,application_id,gmail_connection_id,draft_id,state,attempt_no) on app.dispatches to ojt_delivery_recovery;
grant update (workflow,hold_reason) on app.applications to ojt_delivery_recovery;
grant update (state,last_error_code) on app.dispatches to ojt_delivery_recovery;
grant insert, update (state,lease_token,lease_until,finished_at,last_error_code) on app.jobs to ojt_delivery_recovery;
create policy recover_sending_application on app.applications to ojt_delivery_recovery using (workflow in ('sending','delivery_unknown'))
    with check (workflow='delivery_unknown' and hold_reason='delivery_unknown');
create policy recover_in_flight_dispatch on app.dispatches to ojt_delivery_recovery using (state in ('in_flight','unknown'))
    with check (state='unknown' and last_error_code='delivery_unknown');
create policy recover_read_jobs on app.jobs for select to ojt_delivery_recovery using (kind in ('dispatch','reconcile'));
create policy recover_close_expired_job on app.jobs for update to ojt_delivery_recovery using (kind='dispatch')
    with check (kind='dispatch' and state='succeeded' and last_error_code='delivery_unknown');
create policy recover_schedule_reconciliation on app.jobs for insert to ojt_delivery_recovery with check (kind='reconcile');

create function app.recover_expired_dispatches()
returns integer
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    work record;
    recovered integer := 0;
begin
    for work in
        select j.id as job_id,j.user_id,d.id as dispatch_id,d.application_id,d.gmail_connection_id,d.attempt_no
        from app.jobs j join app.dispatches d on d.user_id=j.user_id and j.payload->>'handoff_id'=d.id::text
            and j.payload->>'handoff_attempt'=d.attempt_no::text and d.state='in_flight'
        where j.kind='dispatch' and ((j.state='running' and j.lease_until<=statement_timestamp()) or j.state='dead')
        order by j.lease_until,j.id limit 50 for update of j skip locked
    loop
        perform from app.applications a where a.id=work.application_id and a.user_id=work.user_id and a.workflow='sending' for update;
        if not found then continue; end if;
        update app.dispatches d set state='unknown',last_error_code='delivery_unknown'
        where d.id=work.dispatch_id and d.user_id=work.user_id and d.state='in_flight' and d.attempt_no=work.attempt_no;
        if not found then continue; end if;
        update app.applications a set workflow='delivery_unknown',hold_reason='delivery_unknown' where a.id=work.application_id and a.user_id=work.user_id;
        update app.jobs j set state='succeeded',lease_token=null,lease_until=null,finished_at=clock_timestamp(),last_error_code='delivery_unknown'
        where j.id=work.job_id;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values(work.user_id,'reconcile',concat(work.dispatch_id,':',work.attempt_no),jsonb_build_object('dispatch_id',work.dispatch_id,
            'application_id',work.application_id,'gmail_connection_id',work.gmail_connection_id,'attempt_no',work.attempt_no),clock_timestamp(),5)
        on conflict (user_id,kind,dedupe_key) do nothing;
        recovered := recovered + 1;
    end loop;
    return recovered;
end;
$$;

grant execute on function app.attached_job(), app.worker_subject(text[]), app.lock_job(uuid, uuid),
    app.finish_job(uuid, uuid, text, timestamptz) to ojt_reconcile_executor;
grant select (user_id,id,workflow) on app.applications to ojt_reconcile_executor;
grant select (id,user_id,application_id,gmail_connection_id,draft_id,state,attempt_no,sender,recipient,subject,body_text,
    rfc_message_id,handoff_at,attachment_manifest,gmail_message_id) on app.dispatches to ojt_reconcile_executor;
grant select (id,user_id,state,version,mailbox_email,scopes), update (state) on app.gmail_connections to ojt_reconcile_executor;
grant update (workflow,hold_reason,applied_at,derived_status) on app.applications to ojt_reconcile_executor;
grant update (state,last_error_code,last_reconciled_at,gmail_message_id,gmail_thread_id,accepted_at) on app.dispatches to ojt_reconcile_executor;
grant select (user_id,kind,dedupe_key), insert on app.jobs to ojt_reconcile_executor;
create policy reconcile_application on app.applications to ojt_reconcile_executor
    using (user_id=(select app.worker_subject(array['reconcile']))) with check (user_id=(select app.worker_subject(array['reconcile'])));
create policy reconcile_dispatch on app.dispatches to ojt_reconcile_executor
    using (user_id=(select app.worker_subject(array['reconcile']))) with check (user_id=(select app.worker_subject(array['reconcile'])));
create policy reconcile_mailbox on app.gmail_connections to ojt_reconcile_executor
    using (user_id=(select app.worker_subject(array['reconcile']))) with check (false);
create policy reconcile_requeue_read on app.jobs for select to ojt_reconcile_executor
    using (kind in ('reconcile','poll_thread') and user_id=(select app.worker_subject(array['reconcile'])));
create policy reconcile_requeue_insert on app.jobs for insert to ojt_reconcile_executor
    with check (kind in ('reconcile','poll_thread') and user_id=(select app.worker_subject(array['reconcile'])));

create function app.open_reconciliation()
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select jsonb_build_object('user_id',d.user_id,'dispatch_id',d.id,'mailbox_id',d.gmail_connection_id,
        'mailbox_version',c.version::text,'mailbox_address',c.mailbox_email,'message_id',d.rfc_message_id,
        'sender',d.sender,'recipient',d.recipient,'subject',d.subject,'body',d.body_text,'artifacts',d.attachment_manifest,
        'handoff_at',d.handoff_at,'attempt_no',d.attempt_no)
    from app.attached_job() j join app.dispatches d on d.user_id=j.user_id and d.id=(j.payload->>'dispatch_id')::uuid
        and d.application_id=(j.payload->>'application_id')::uuid and d.gmail_connection_id=(j.payload->>'gmail_connection_id')::uuid
        and d.attempt_no=(j.payload->>'attempt_no')::integer and d.state='unknown'
    join app.applications a on a.id=d.application_id and a.user_id=d.user_id and a.workflow='delivery_unknown'
    left join app.gmail_connections c on c.user_id=d.user_id and c.id=d.gmail_connection_id and c.state='connected'
        and 'https://www.googleapis.com/auth/gmail.readonly'=any(c.scopes)
    where j.kind='reconcile';
$$;

create function app.finish_reconciliation(result text, mailbox_revision bigint, message_id text, thread_id text, accepted timestamptz)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    sealed record;
    moment timestamptz := clock_timestamp();
    next_check timestamptz;
begin
    if lease.kind is distinct from 'reconcile' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    perform from app.applications a where a.user_id=lease.user_id and a.id=(lease.payload->>'application_id')::uuid
        and a.workflow='delivery_unknown' for update;
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;
    select d.id,d.application_id,d.gmail_connection_id,d.handoff_at into sealed from app.dispatches d
    where d.user_id=lease.user_id and d.id=(lease.payload->>'dispatch_id')::uuid and d.application_id=(lease.payload->>'application_id')::uuid
        and d.gmail_connection_id=(lease.payload->>'gmail_connection_id')::uuid and d.state='unknown'
        and d.attempt_no=(lease.payload->>'attempt_no')::integer for update;
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;

    if result='verified' then
        perform from app.gmail_connections c where c.user_id=lease.user_id and c.id=sealed.gmail_connection_id
            and c.state='connected' and c.version=mailbox_revision and 'https://www.googleapis.com/auth/gmail.readonly'=any(c.scopes) for share;
        if not found then result:='sent_search_unavailable';
        elsif message_id is null or message_id !~ '^[[:graph:]]{1,255}$' or thread_id is null or thread_id !~ '^[[:graph:]]{1,255}$'
            or accepted is null or accepted<sealed.handoff_at-interval '2 minutes' or accepted>moment+interval '5 minutes'
            or exists(select from app.dispatches d where d.user_id=lease.user_id and d.gmail_connection_id=sealed.gmail_connection_id
                and d.gmail_message_id=message_id and d.id<>sealed.id) then result:='sent_conflict'; end if;
    end if;
    if result='verified' then
        update app.dispatches d set state='accepted',accepted_at=accepted,gmail_message_id=message_id,gmail_thread_id=thread_id,
            last_reconciled_at=moment,last_error_code=null where d.user_id=lease.user_id and d.id=sealed.id;
        update app.applications a set workflow='sent',derived_status='applied',applied_at=accepted,hold_reason=null
        where a.user_id=lease.user_id and a.id=sealed.application_id;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values(lease.user_id,'poll_thread',concat(sealed.id,':initial'),jsonb_build_object('dispatch_id',sealed.id,
            'application_id',sealed.application_id,'gmail_connection_id',sealed.gmail_connection_id,'gmail_thread_id',thread_id),moment,5)
        on conflict (user_id,kind,dedupe_key) do nothing;
    else
        if result not in ('sent_not_found','sent_conflict','sent_search_unavailable') or result is null then result:='sent_search_unavailable'; end if;
        next_check:=moment+case when result='sent_conflict' then interval '15 minutes' else interval '5 minutes' end;
        update app.dispatches d set last_reconciled_at=moment,last_error_code=result where d.id=sealed.id and d.user_id=lease.user_id;
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        values(lease.user_id,'reconcile',concat(sealed.id,':',lease.payload->>'attempt_no',':',floor(extract(epoch from next_check)/300)),
            lease.payload,next_check,5) on conflict (user_id,kind,dedupe_key) do nothing;
    end if;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then raise serialization_failure using message='Reconciliation lease changed'; end if;
    return true;
end;
$$;

alter function app.recover_expired_dispatches() owner to ojt_delivery_recovery;
alter function app.open_reconciliation() owner to ojt_reconcile_executor;
alter function app.finish_reconciliation(text,bigint,text,text,timestamptz) owner to ojt_reconcile_executor;
revoke execute on function app.recover_expired_dispatches(),app.open_reconciliation(),app.finish_reconciliation(text,bigint,text,text,timestamptz) from public;
grant execute on function app.recover_expired_dispatches(),app.open_reconciliation(),app.finish_reconciliation(text,bigint,text,text,timestamptz) to ojt_reconcile;
revoke create on schema app from ojt_delivery_recovery,ojt_reconcile_executor;
revoke ojt_delivery_recovery,ojt_reconcile_executor from current_user;

commit;
