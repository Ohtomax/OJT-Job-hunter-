begin;

create role ojt_reply_executor nologin;
grant ojt_reply_executor to current_user with admin option;
grant usage, create on schema app to ojt_reply_executor;
grant execute on function app.attached_job(),app.worker_subject(text[]),app.lock_job(uuid,uuid),
    app.finish_job(uuid,uuid,text,timestamptz) to ojt_reply_executor;
revoke select on app.thread_messages, app.action_items from ojt_reply;
grant select (id,user_id,application_id,gmail_message_id,provider_time,direction,body_text,parse_state) on app.thread_messages to ojt_reply_executor;
grant update (parse_state,parser_version,classification,extraction,processed_at) on app.thread_messages to ojt_reply_executor;
grant select (id,user_id,workflow,derived_status,status_message_id,last_reply_at), update (derived_status,status_message_id,last_reply_at)
    on app.applications to ojt_reply_executor;
grant select (user_id,time_zone) on app.profiles to ojt_reply_executor;
grant select (id,user_id,thread_message_id,item_key), insert on app.action_items to ojt_reply_executor;

create policy extract_message_scope on app.thread_messages to ojt_reply_executor
    using (user_id=(select app.worker_subject(array['extract_reply']))) with check (user_id=(select app.worker_subject(array['extract_reply'])));
create policy extract_application_scope on app.applications to ojt_reply_executor
    using (user_id=(select app.worker_subject(array['extract_reply']))) with check (user_id=(select app.worker_subject(array['extract_reply'])));
create policy extract_profile_scope on app.profiles for select to ojt_reply_executor
    using (user_id=(select app.worker_subject(array['extract_reply'])));
create policy extract_existing_item on app.action_items for select to ojt_reply_executor
    using (user_id=(select app.worker_subject(array['extract_reply'])));
create policy extract_insert_item on app.action_items for insert to ojt_reply_executor
    with check (user_id=(select app.worker_subject(array['extract_reply'])) and not done);

create function app.open_reply_extraction()
returns jsonb
language sql stable security definer
set search_path = pg_catalog
as $$
    select jsonb_build_object('body',m.body_text)
    from app.attached_job() j join app.thread_messages m on m.user_id=j.user_id
        and m.application_id=(j.payload->>'application_id')::uuid and m.id=(j.payload->>'thread_message_id')::uuid
    join app.applications a on a.user_id=m.user_id and a.id=m.application_id and a.workflow='sent'
    where j.kind='extract_reply' and m.direction='inbound' and m.parse_state='pending' and m.body_text is not null;
$$;

create function app.finish_reply_extraction(parser text, extracted jsonb)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    application record;
    observed record;
    old_marker record;
    proposed text := extracted->>'classification';
    excerpt text := extracted->>'quote';
    drafted_zone text;
    parsed_state text := extracted->>'state';
begin
    if lease.kind is distinct from 'extract_reply' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    select a.id,a.derived_status,a.status_message_id into application from app.applications a where a.user_id=lease.user_id
        and a.id=(lease.payload->>'application_id')::uuid and a.workflow='sent' for update;
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;
    select m.id,m.gmail_message_id,m.provider_time,m.body_text into observed from app.thread_messages m where m.user_id=lease.user_id
        and m.id=(lease.payload->>'thread_message_id')::uuid and m.application_id=application.id
        and m.direction='inbound' and m.body_text is not null and m.parse_state='pending' for update;
    if not found then return app.finish_job(lease.id,lease.lease_token,null,null); end if;

    if parsed_state not in ('complete','needs_review') or parsed_state is null or parser is null or btrim(parser)='' then
        raise invalid_parameter_value using message='Invalid reply extraction';
    end if;
    if proposed is not null and (proposed not in ('replied','interview_invite','assessment','rejected') or excerpt is null
        or char_length(excerpt) not between 3 and 1500 or position(excerpt in observed.body_text)=0) then
        raise invalid_parameter_value using message='Reply classification citation is unavailable';
    end if;
    if jsonb_typeof(extracted->'actions') is distinct from 'array' or jsonb_array_length(extracted->'actions')>20 then
        raise invalid_parameter_value using message='Invalid reply checklist';
    end if;

    select p.time_zone into drafted_zone from app.profiles p where p.user_id=lease.user_id;
    insert into app.action_items(user_id,application_id,thread_message_id,item_key,kind,label,evidence_quote,due_text,due_at,due_zone)
    select lease.user_id,application.id,observed.id,i.item_key,i.kind,i.label,i.evidence_quote,i.due_text,
        case when i.exact_due is not null then i.exact_due
            when i.local_date is not null then ((i.local_date+1)::timestamp at time zone drafted_zone)-interval '1 millisecond' end,
        case when i.exact_due is not null then 'UTC' when i.local_date is not null then drafted_zone end
    from jsonb_to_recordset(extracted->'actions') i(item_key text,kind text,label text,evidence_quote text,due_text text,
        local_date date,exact_due timestamptz)
    where i.item_key ~ '^[a-f0-9]{64}$' and i.kind in ('document','next_step') and char_length(i.label) between 3 and 160
        and char_length(i.evidence_quote) between 3 and 1500 and position(i.evidence_quote in observed.body_text)>0
        and position(i.label in i.evidence_quote)>0 and (i.due_text is null or position(i.due_text in i.evidence_quote)>0)
    on conflict (user_id,thread_message_id,item_key) do nothing;

    update app.thread_messages m set parse_state=parsed_state,parser_version=parser,classification=proposed,
        extraction=extracted,processed_at=clock_timestamp() where m.user_id=lease.user_id and m.id=observed.id;
    select m.provider_time,m.gmail_message_id into old_marker from app.thread_messages m where m.user_id=lease.user_id
        and m.application_id=application.id and m.id=application.status_message_id;
    if proposed is not null and (old_marker.provider_time is null or (observed.provider_time,observed.gmail_message_id collate "C")
        >(old_marker.provider_time,old_marker.gmail_message_id collate "C"))
        and (proposed<>'replied' or application.derived_status in ('prospect','applied','replied')) then
        update app.applications a set derived_status=proposed,status_message_id=observed.id,
            last_reply_at=greatest(a.last_reply_at,observed.provider_time) where a.user_id=lease.user_id and a.id=application.id;
    else
        update app.applications a set last_reply_at=greatest(a.last_reply_at,observed.provider_time)
        where a.user_id=lease.user_id and a.id=application.id and (a.last_reply_at is null or a.last_reply_at<observed.provider_time);
    end if;
    if not app.finish_job(lease.id,lease.lease_token,null,null) then raise serialization_failure using message='Reply extraction lease changed'; end if;
    return true;
end;
$$;

create function app.defer_reply_extraction()
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    lease app.jobs := app.attached_job();
    retry_at timestamptz;
begin
    if lease.kind is distinct from 'extract_reply' or not app.lock_job(lease.id,lease.lease_token) then return false; end if;
    if lease.attempts < lease.max_attempts then
        retry_at:=clock_timestamp()+make_interval(secs=>least(300,5*power(2,lease.attempts-1)+random()*5));
    else
        update app.thread_messages m set parse_state='failed',processed_at=clock_timestamp()
        where m.user_id=lease.user_id and m.application_id=(lease.payload->>'application_id')::uuid
            and m.id=(lease.payload->>'thread_message_id')::uuid and m.direction='inbound' and m.parse_state='pending';
    end if;
    if not app.finish_job(lease.id,lease.lease_token,'reply_extraction_unavailable',retry_at) then
        raise serialization_failure using message='Reply extraction lease changed';
    end if;
    return true;
end;
$$;

alter function app.open_reply_extraction() owner to ojt_reply_executor;
alter function app.finish_reply_extraction(text,jsonb) owner to ojt_reply_executor;
alter function app.defer_reply_extraction() owner to ojt_reply_executor;
revoke execute on function app.open_reply_extraction(),app.finish_reply_extraction(text,jsonb),app.defer_reply_extraction() from public;
grant execute on function app.open_reply_extraction(),app.finish_reply_extraction(text,jsonb),app.defer_reply_extraction() to ojt_reply;
revoke create on schema app from ojt_reply_executor;
revoke ojt_reply_executor from current_user;

commit;
