begin;

drop trigger gmail_connections_advance_row_version on app.gmail_connections;
create trigger gmail_connections_advance_row_version before update on app.gmail_connections for each row
    when ((old.mailbox_email,old.scopes,old.state,old.connected_at,old.disconnected_at,old.token_ciphertext,old.wrapped_key,
        old.kms_key_ref,old.nonce,old.auth_tag,old.crypto_version,old.version) is distinct from
        (new.mailbox_email,new.scopes,new.state,new.connected_at,new.disconnected_at,new.token_ciphertext,new.wrapped_key,
        new.kms_key_ref,new.nonce,new.auth_tag,new.crypto_version,new.version)) execute function app.advance_row_version();

create role ojt_poll_executor nologin;
grant ojt_poll_executor to current_user with admin option;
grant usage, create on schema app to ojt_poll_executor;
grant execute on function app.attached_job(),app.worker_subject(text[]),app.lock_job(uuid,uuid),
    app.finish_job(uuid,uuid,text,timestamptz) to ojt_poll_executor;
grant execute on function app.valid_rule_values(text[]) to ojt_poll_executor, ojt_dispatch_executor;
grant select (user_id), update (user_id) on app.profiles to ojt_poll_executor;
grant select (user_id,id,state,version,mailbox_email,scopes,last_sync_at), update (last_sync_at) on app.gmail_connections to ojt_poll_executor;
grant select (user_id,id,application_id,gmail_connection_id,gmail_thread_id,gmail_message_id,state,rfc_message_id,sender,
    recipient,subject,body_text,accepted_at,attachment_manifest,last_sync_at), update (sync_status,last_sync_at)
    on app.dispatches to ojt_poll_executor;
grant select (id,user_id,application_id,dispatch_id,gmail_connection_id,gmail_thread_id,gmail_message_id,rfc_message_id,parse_state),
    insert on app.thread_messages to ojt_poll_executor;
grant select (user_id,kind,dedupe_key), insert on app.jobs to ojt_poll_executor;

create policy poll_lock_profile on app.profiles to ojt_poll_executor
    using (user_id=(select app.worker_subject(array['poll_thread']))) with check (false);
create policy poll_update_mailbox on app.gmail_connections to ojt_poll_executor
    using (user_id=(select app.worker_subject(array['poll_thread']))) with check (user_id=(select app.worker_subject(array['poll_thread'])));
create policy poll_update_thread on app.dispatches to ojt_poll_executor
    using (user_id=(select app.worker_subject(array['poll_thread']))) with check (user_id=(select app.worker_subject(array['poll_thread'])));
create policy poll_read_observations on app.thread_messages for select to ojt_poll_executor
    using (user_id=(select app.worker_subject(array['poll_thread'])));
create policy poll_create_observations on app.thread_messages for insert to ojt_poll_executor
    with check (user_id=(select app.worker_subject(array['poll_thread'])));
create policy poll_follow_on_jobs on app.jobs for select to ojt_poll_executor
    using (user_id=(select app.worker_subject(array['poll_thread'])) and kind in ('poll_thread','extract_reply'));
create policy poll_insert_jobs on app.jobs for insert to ojt_poll_executor
    with check (user_id=(select app.worker_subject(array['poll_thread'])) and kind in ('poll_thread','extract_reply'));

create function app.open_thread_poll()
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select jsonb_build_object('user_id',d.user_id,'mailbox_id',d.gmail_connection_id,'mailbox_version',c.version::text,
        'mailbox_address',c.mailbox_email,'thread_id',d.gmail_thread_id,
        'anchors',(select jsonb_agg(jsonb_build_object('dispatch_id',a.id,'message_id',a.gmail_message_id,'rfc_message_id',a.rfc_message_id,
            'sender',a.sender,'recipient',a.recipient,'subject',a.subject,'body_text',a.body_text,'accepted_at',a.accepted_at,
            'attachments',a.attachment_manifest) order by a.id)
            from app.dispatches a where a.user_id=d.user_id and a.gmail_connection_id=d.gmail_connection_id
                and a.gmail_thread_id=d.gmail_thread_id and a.state='accepted'),
        'observed',coalesce((select jsonb_agg(jsonb_build_object('dispatch_id',m.dispatch_id,'message_id',m.gmail_message_id,
            'rfc_message_id',m.rfc_message_id)) from (select tm.dispatch_id,tm.gmail_message_id,tm.rfc_message_id from app.thread_messages tm
                where tm.user_id=d.user_id and tm.gmail_connection_id=d.gmail_connection_id and tm.gmail_thread_id=d.gmail_thread_id
                order by tm.id limit 1000) m),'[]'))
    from app.attached_job() j join app.dispatches d on d.user_id=j.user_id and d.id=(j.payload->>'dispatch_id')::uuid
        and d.application_id=(j.payload->>'application_id')::uuid and d.gmail_connection_id=(j.payload->>'gmail_connection_id')::uuid
        and d.gmail_thread_id=j.payload->>'gmail_thread_id' and d.state='accepted'
    left join app.gmail_connections c on c.user_id=d.user_id and c.id=d.gmail_connection_id and c.state='connected'
        and 'https://www.googleapis.com/auth/gmail.readonly'=any(c.scopes)
    where j.kind='poll_thread';
$$;

create function app.finish_thread_poll(mailbox_revision bigint, expected_anchors uuid[], observations jsonb, fetched boolean)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    thread text;
    mailbox uuid;
    active boolean;
    current_anchors uuid[];
    moment timestamptz := clock_timestamp();
    next_check timestamptz := moment+interval '5 minutes';
begin
    if lease.kind is distinct from 'poll_thread' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    select d.gmail_thread_id,d.gmail_connection_id into thread,mailbox from app.dispatches d where d.user_id=lease.user_id
        and d.id=(lease.payload->>'dispatch_id')::uuid and d.application_id=(lease.payload->>'application_id')::uuid
        and d.gmail_connection_id=(lease.payload->>'gmail_connection_id')::uuid and d.gmail_thread_id=lease.payload->>'gmail_thread_id'
        and d.state='accepted';
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;

    perform from app.profiles p where p.user_id=lease.user_id for key share;
    perform from app.gmail_connections c where c.user_id=lease.user_id and c.id=mailbox and c.version=mailbox_revision
        and c.state='connected' and 'https://www.googleapis.com/auth/gmail.readonly'=any(c.scopes) for update;
    active := found;
    select array_agg(d.id order by d.id) into current_anchors from app.dispatches d where d.user_id=lease.user_id
        and d.gmail_connection_id=mailbox and d.gmail_thread_id=thread and d.state='accepted';
    fetched := coalesce(fetched,false) and active and current_anchors is not distinct from expected_anchors;

    if fetched then
        with inserted as (
            insert into app.thread_messages (user_id,application_id,dispatch_id,gmail_connection_id,gmail_message_id,gmail_thread_id,
                rfc_message_id,direction,sender,recipients,subject,body_text,provider_time,attachments,body_state,parse_state)
            select lease.user_id,d.application_id,d.id,mailbox,o.gmail_message_id,thread,o.rfc_message_id,o.direction,o.sender,
                o.recipients,o.subject,o.body_text,o.provider_time,o.attachments,
                case when o.body_text is null then 'unavailable' else 'complete' end,
                case when o.direction='inbound' and o.requires_extraction and nullif(btrim(o.body_text),'') is not null then 'pending' else 'skipped' end
            from jsonb_to_recordset(observations) as o(dispatch_id uuid,gmail_message_id text,rfc_message_id text,direction text,
                sender text,recipients text[],subject text,body_text text,provider_time timestamptz,attachments jsonb,requires_extraction boolean)
            join app.dispatches d on d.user_id=lease.user_id and d.id=o.dispatch_id and d.id=any(current_anchors)
            on conflict (gmail_connection_id,gmail_message_id) do nothing returning id, application_id, parse_state
        )
        insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
        select lease.user_id,'extract_reply',concat(mailbox,':',i.id),jsonb_build_object('application_id',i.application_id,
            'thread_message_id',i.id),moment,5 from inserted i where i.parse_state='pending';

        update app.gmail_connections c set last_sync_at=greatest(c.last_sync_at,moment) where c.id=mailbox and c.user_id=lease.user_id;
    end if;
    update app.dispatches d set sync_status=case when fetched then 'current' else 'unavailable' end,
        last_sync_at=case when fetched then greatest(d.last_sync_at,moment) else d.last_sync_at end
    where d.user_id=lease.user_id and d.id=any(current_anchors);

    insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    values(lease.user_id,'poll_thread',concat(mailbox,':',thread,':',floor(extract(epoch from next_check)/300)),lease.payload,next_check,5)
    on conflict (user_id,kind,dedupe_key) do nothing;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then raise serialization_failure using message='Thread polling lease changed'; end if;
    return true;
end;
$$;

alter function app.open_thread_poll() owner to ojt_poll_executor;
alter function app.finish_thread_poll(bigint,uuid[],jsonb,boolean) owner to ojt_poll_executor;
revoke execute on function app.open_thread_poll(),app.finish_thread_poll(bigint,uuid[],jsonb,boolean) from public;
grant execute on function app.open_thread_poll(),app.finish_thread_poll(bigint,uuid[],jsonb,boolean) to ojt_mail_poll;
revoke create on schema app from ojt_poll_executor;
revoke ojt_poll_executor from current_user;

commit;
