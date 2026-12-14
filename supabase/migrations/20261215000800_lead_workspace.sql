begin;

create table app.lead_preferences (
    user_id uuid not null references app.profiles(user_id) on delete cascade,
    module text not null check (module in ('freelancer','facebook')),
    filters jsonb not null default '{}' check (jsonb_typeof(filters)='object'),
    version bigint not null default 1 check (version>0),
    created_at timestamptz not null default statement_timestamp(),
    updated_at timestamptz not null default statement_timestamp(),
    primary key(user_id,module)
);
create table app.leads (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references app.profiles(user_id) on delete cascade,
    module text not null check (module in ('freelancer','facebook')),
    identity_key text not null check (identity_key ~ '^[a-f0-9]{64}$'),
    identity_aliases text[] not null default '{}' check (cardinality(identity_aliases)<=8),
    title text check (length(title) between 1 and 255),
    excerpt text check (length(excerpt)<=8000),
    skills text[] not null default '{}' check (cardinality(skills)<=50),
    budget_currency text check (budget_currency ~ '^[A-Z]{3}$'),
    budget_basis text check (budget_basis in ('fixed','hourly')),
    budget_min numeric(16,4) check (budget_min>=0),
    budget_max numeric(16,4) check (budget_max>=budget_min),
    contact_instruction text check (contact_instruction in ('proposal','public_reply','private_reply','blocked','unspecified')),
    availability text not null default 'unknown' check (availability in ('open','closed','unknown')),
    decision text not null default 'review' check (decision in ('matched','review','excluded')),
    priority integer not null default 0 check (priority between 0 and 4),
    match_reasons text[] not null default '{}' check (cardinality(match_reasons)<=8),
    review_flags text[] not null default '{}' check (cardinality(review_flags)<=8),
    preference_version bigint check (preference_version>0),
    scorer_version text,
    content_digest text check (content_digest ~ '^[a-f0-9]{64}$'),
    draft_text text check (length(draft_text)<=4000),
    draft_origin text check (draft_origin in ('generated','user')),
    draft_input_digest text check (draft_input_digest ~ '^[a-f0-9]{64}$'),
    draft_needs_review boolean not null default false,
    state text not null default 'new' check (state in (
        'new','saved','dismissed','do_not_contact','bid_submitted','contacted','replied','won','lost'
    )),
    action_at timestamptz,
    follow_up_at timestamptz,
    posted_at timestamptz,
    expires_at timestamptz,
    first_seen_at timestamptz not null default statement_timestamp(),
    last_seen_at timestamptz not null default statement_timestamp() check (last_seen_at>=first_seen_at),
    first_matched_at timestamptz,
    retention_days integer not null default 90 check (retention_days between 1 and 90),
    purge_at timestamptz not null,
    version bigint not null default 1 check (version>0),
    created_at timestamptz not null default statement_timestamp(),
    updated_at timestamptz not null default statement_timestamp(),
    unique(user_id,id),
    unique(user_id,module,id),
    unique(user_id,module,identity_key),
    check ((draft_text is null)=(draft_origin is null)),
    check (budget_min is null or num_nonnulls(budget_currency,budget_basis,budget_max)=3),
    check (budget_max is null or budget_min is not null),
    check (contact_instruction is distinct from 'blocked' or draft_text is null),
    check (state<>'contacted' or module='facebook'),
    check (state<>'bid_submitted' or module='freelancer'),
    check (follow_up_at is null or (action_at is not null and state in ('bid_submitted','contacted','replied'))),
    check (state<>'do_not_contact' or num_nonnulls(title,excerpt,draft_text,action_at,first_matched_at)=0),
    check (state='do_not_contact' or title is not null)
);
create table app.lead_origins (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null,
    module text not null check (module in ('freelancer','facebook')),
    lead_id uuid not null,
    source_id uuid not null,
    external_key text not null check (external_key ~ '^[a-f0-9]{64}$'),
    link text not null check (length(link)<=4096 and link like 'https://%'),
    link_digest text not null check (link_digest ~ '^[a-f0-9]{64}$'),
    content_digest text not null check (content_digest ~ '^[a-f0-9]{64}$'),
    observed_at timestamptz not null,
    version bigint not null default 1 check (version>0),
    created_at timestamptz not null default statement_timestamp(),
    updated_at timestamptz not null default statement_timestamp(),
    unique(user_id,id),
    unique(user_id,source_id,external_key),
    foreign key(user_id,module,lead_id) references app.leads(user_id,module,id) on delete cascade,
    foreign key(user_id,module,source_id) references app.discovery_sources(user_id,module,id) on delete restrict
);
create index leads_rank_idx on app.leads(user_id,module,priority desc,first_matched_at desc nulls last,id desc);
create index leads_follow_up_idx on app.leads(user_id,follow_up_at) where follow_up_at is not null;
create index leads_expiry_idx on app.leads(user_id,purge_at);
create index lead_identity_alias_idx on app.leads using gin(identity_aliases);
create index lead_origins_lead_idx on app.lead_origins(user_id,lead_id);
create index lead_origins_link_idx on app.lead_origins(user_id,module,link_digest);
create trigger lead_preferences_version before update on app.lead_preferences for each row execute function app.advance_row_version();
create trigger leads_version before update on app.leads for each row execute function app.advance_row_version();
create trigger lead_origins_version before update on app.lead_origins for each row execute function app.advance_row_version();
alter table app.lead_preferences enable row level security;
alter table app.lead_preferences force row level security;
alter table app.leads enable row level security;
alter table app.leads force row level security;
alter table app.lead_origins enable row level security;
alter table app.lead_origins force row level security;

create role ojt_lead_control_executor nologin;
grant ojt_lead_control_executor to current_user with admin option;
grant usage,create on schema app to ojt_lead_control_executor;
grant execute on function app.candidate_subject() to ojt_lead_control_executor;
grant select on app.lead_preferences,app.leads,app.lead_origins to ojt_api;
grant select,insert,update on app.lead_preferences to ojt_lead_control_executor;
grant select,update,delete on app.leads to ojt_lead_control_executor;
grant select,delete on app.lead_origins to ojt_lead_control_executor;
create policy lead_preferences_api on app.lead_preferences for select to ojt_api using (user_id=app.candidate_subject());
create policy leads_api on app.leads for select to ojt_api
    using (user_id=app.candidate_subject() and purge_at>statement_timestamp());
create policy lead_origins_api on app.lead_origins for select to ojt_api
    using (user_id=app.candidate_subject() and exists (select from app.leads l
        where l.user_id=lead_origins.user_id and l.id=lead_origins.lead_id and l.state<>'do_not_contact'));
create policy lead_preferences_control on app.lead_preferences to ojt_lead_control_executor
    using (user_id=app.candidate_subject()) with check (user_id=app.candidate_subject());
create policy leads_control on app.leads to ojt_lead_control_executor
    using (user_id=app.candidate_subject() and purge_at>statement_timestamp())
    with check (user_id=app.candidate_subject());
create policy lead_origins_control on app.lead_origins to ojt_lead_control_executor
    using (user_id=app.candidate_subject());

create function app.update_lead_preferences(selected_module text, expected_version bigint, patch jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
declare owner uuid := app.candidate_subject();
begin
    if owner is null or selected_module not in ('freelancer','facebook') or jsonb_typeof(patch)<>'object' then return false; end if;
    if expected_version=1 then
        insert into app.lead_preferences(user_id,module,filters,version) values(owner,selected_module,patch,2)
        on conflict (user_id,module) do nothing;
        if found then return true; end if;
    end if;
    update app.lead_preferences p set filters=p.filters||patch
    where user_id=owner and module=selected_module and version=expected_version;
    return found;
end;
$$;

create function app.update_candidate_lead(lead_key uuid, expected_version bigint, patch jsonb)
returns text language plpgsql security definer set search_path=pg_catalog
as $$
declare
    item app.leads;
    next_state text;
    action_state text;
    action_time timestamptz;
    follow_up timestamptz;
    latest timestamptz := statement_timestamp();
begin
    select * into item from app.leads where user_id=app.candidate_subject() and id=lead_key for update;
    if not found then return 'missing'; end if;
    if item.version is distinct from expected_version then return 'conflict'; end if;
    next_state := coalesce(patch->>'state',item.state);
    action_state := case when item.module='freelancer' then 'bid_submitted' else 'contacted' end;
    if next_state<>item.state and not (case item.state
        when 'new' then next_state in ('saved','dismissed','do_not_contact',action_state)
        when 'saved' then next_state in ('dismissed','do_not_contact',action_state)
        when action_state then next_state in ('replied','won','lost','do_not_contact')
        when 'replied' then next_state in ('won','lost','do_not_contact') else false end) then return 'invalid_state'; end if;

    if next_state='do_not_contact' then
        if item.state='do_not_contact' then return 'invalid_state'; end if;
        update app.leads set state=next_state,title=null,excerpt=null,skills='{}',budget_currency=null,budget_basis=null,
            budget_min=null,budget_max=null,contact_instruction=null,availability='unknown',decision='excluded',priority=0,
            match_reasons='{}',review_flags='{}',preference_version=null,scorer_version=null,content_digest=null,
            draft_text=null,draft_origin=null,draft_input_digest=null,draft_needs_review=false,action_at=null,follow_up_at=null,
            posted_at=null,expires_at=null,first_matched_at=null,first_seen_at=latest,last_seen_at=latest,
            purge_at=least(item.purge_at,latest+make_interval(days=>item.retention_days))
        where user_id=item.user_id and id=item.id;
        delete from app.lead_origins where user_id=item.user_id and lead_id=item.id;
        return 'updated';
    end if;

    if patch ? 'draft_text' and (item.decision<>'matched' or item.contact_instruction='blocked' or item.availability='closed'
        or item.expires_at<=latest or next_state in ('dismissed','won','lost')) then return 'invalid_state'; end if;
    action_time := coalesce(item.action_at,case when next_state=action_state then latest end);
    follow_up := case when patch ? 'follow_up_at' then (patch->>'follow_up_at')::timestamptz else item.follow_up_at end;
    if next_state in ('dismissed','won','lost') then follow_up:=null; end if;
    if follow_up is not null and (action_time is null or item.contact_instruction='blocked') then return 'invalid_state'; end if;
    update app.leads set state=next_state,action_at=action_time,follow_up_at=follow_up,
        draft_text=case when patch ? 'draft_text' then patch->>'draft_text' else item.draft_text end,
        draft_origin=case when patch ? 'draft_text' then case when patch->>'draft_text' is not null then 'user' end else item.draft_origin end,
        draft_input_digest=case when patch ? 'draft_text' then item.content_digest else item.draft_input_digest end,
        draft_needs_review=case when patch ? 'draft_text' then false else item.draft_needs_review end,
        purge_at=latest+make_interval(days=>item.retention_days)
    where user_id=item.user_id and id=item.id;
    return 'updated';
end;
$$;

create function app.delete_candidate_lead(lead_key uuid,expected_version bigint)
returns text language plpgsql security definer set search_path=pg_catalog
as $$
declare current_version bigint;
begin
    select version into current_version from app.leads where user_id=app.candidate_subject() and id=lead_key for update;
    if not found then return 'missing'; end if;
    if current_version is distinct from expected_version then return 'conflict'; end if;
    delete from app.leads where user_id=app.candidate_subject() and id=lead_key;
    return 'deleted';
end;
$$;

alter function app.update_lead_preferences(text,bigint,jsonb) owner to ojt_lead_control_executor;
alter function app.update_candidate_lead(uuid,bigint,jsonb) owner to ojt_lead_control_executor;
alter function app.delete_candidate_lead(uuid,bigint) owner to ojt_lead_control_executor;
revoke execute on function app.update_lead_preferences(text,bigint,jsonb),
    app.update_candidate_lead(uuid,bigint,jsonb),app.delete_candidate_lead(uuid,bigint) from public;
grant execute on function app.update_lead_preferences(text,bigint,jsonb),
    app.update_candidate_lead(uuid,bigint,jsonb),app.delete_candidate_lead(uuid,bigint) to ojt_api;
revoke create on schema app from ojt_lead_control_executor;
revoke ojt_lead_control_executor from current_user;
commit;
