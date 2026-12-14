begin;

alter table app.leads add column similar_text_key text check (similar_text_key ~ '^[a-f0-9]{64}$');
create index leads_similar_group_text_idx on app.leads(user_id,similar_text_key)
    where module='facebook' and similar_text_key is not null;

grant ojt_alert_executor,ojt_lead_evaluation_executor to current_user with admin option;
grant create on schema app to ojt_alert_executor,ojt_lead_evaluation_executor;

create function app.flag_similar_facebook_post()
returns trigger language plpgsql security definer set search_path=pg_catalog
as $$
declare normalized text;
begin
    new.similar_text_key := null;
    if new.module<>'facebook' or new.excerpt is null then return new; end if;
    normalized := btrim(regexp_replace(lower(new.excerpt),'[^[:alnum:]]+',' ','g'));
    if length(normalized)<35 then return new; end if;
    new.similar_text_key := encode(sha256(convert_to(normalized,'UTF8')),'hex');
    if exists (select from app.leads l where l.user_id=new.user_id and l.module='facebook' and l.id<>new.id
        and l.similar_text_key=new.similar_text_key and l.purge_at>statement_timestamp()
        and l.state<>'do_not_contact') and not 'possible_cross_post'=any(new.review_flags)
        and cardinality(new.review_flags)<8 then
        new.review_flags := array_append(new.review_flags,'possible_cross_post');
    end if;
    return new;
end;
$$;
alter function app.flag_similar_facebook_post() owner to ojt_alert_executor;
create trigger identify_similar_facebook_posts before insert or update of excerpt on app.leads
    for each row execute function app.flag_similar_facebook_post();
revoke execute on function app.flag_similar_facebook_post() from public;

create or replace function app.open_lead_evaluation()
returns jsonb language sql stable security definer set search_path=pg_catalog
as $$
    select jsonb_build_object('module',l.module,'title',l.title,'excerpt',l.excerpt,'skills',l.skills,
        'contact_instruction',l.contact_instruction,'availability',l.availability,'expires_at',l.expires_at,
        'posted_at',l.posted_at,'budget_currency',l.budget_currency,'budget_basis',l.budget_basis,
        'budget_min',l.budget_min::text,'budget_max',l.budget_max::text,'filters',coalesce(p.filters,'{}'::jsonb),
        'review_flags',l.review_flags)
    from app.attached_job() j join app.leads l on l.user_id=j.user_id and l.id::text=j.payload->>'lead_id'
    left join app.lead_preferences p on p.user_id=l.user_id and p.module=l.module
    where j.kind='evaluate_lead' and l.version::text=j.payload->>'lead_version'
        and l.content_digest=j.payload->>'content_digest' and coalesce(p.version,1)::text=j.payload->>'preference_version'
        and l.state not in ('dismissed','do_not_contact','won','lost')
        and exists(select from app.lead_origins o
            join app.discovery_sources s on s.user_id=o.user_id and s.id=o.source_id
            where o.user_id=l.user_id and o.lead_id=l.id and s.enabled
                and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()))
$$;

revoke create on schema app from ojt_alert_executor,ojt_lead_evaluation_executor;
revoke ojt_alert_executor,ojt_lead_evaluation_executor from current_user;
commit;
