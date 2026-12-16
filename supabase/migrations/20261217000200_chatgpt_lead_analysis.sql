begin;

-- The assessment shares the lead's ownership and retention. Keep the user's
-- editable draft separate so inference can never replace it.
alter table app.leads add column ai_review jsonb check (
    ai_review is null or (jsonb_typeof(ai_review)='object' and octet_length(ai_review::text)<=16384
    and ai_review ?& array['fit','skills_digest','analyzed_at','evidence','draft']
    and ai_review->>'fit' in ('strong','possible','weak')
    and ai_review->>'skills_digest' ~ '^[a-f0-9]{64}$' and state<>'do_not_contact')
);
create function app.invalidate_lead_analysis()
returns trigger language plpgsql set search_path=pg_catalog
as $$
begin
    if new.content_digest is distinct from old.content_digest or new.decision<>'matched'
        or new.contact_instruction is distinct from old.contact_instruction or new.availability='closed'
        or new.state in ('dismissed','do_not_contact') or cardinality(new.review_flags)>0 then
        new.ai_review := null;
    end if;
    return new;
end;
$$;
revoke execute on function app.invalidate_lead_analysis() from public;
create trigger clear_stale_lead_analysis before update on app.leads
    for each row when (old.ai_review is not null) execute function app.invalidate_lead_analysis();

grant ojt_lead_control_executor to current_user with admin option;
grant create on schema app to ojt_lead_control_executor;
grant execute on function app.current_workspace(), app.get_automation_settings() to ojt_lead_control_executor;
grant select on app.discovery_sources to ojt_lead_control_executor;
create policy analysis_source_scope on app.discovery_sources for select to ojt_lead_control_executor
    using (user_id=app.candidate_subject() and method='browser' and not simulated and module in ('facebook','freelancer'));

-- Select only the latest approved public observation. An earlier public origin
-- must never qualify text supplied later by another channel.
create function app.lead_for_analysis(target_module text, skill_hash text, skipped uuid[], target_id uuid)
returns table (id uuid, version bigint, title text, excerpt text, contact_instruction text)
language sql stable security definer set search_path=pg_catalog
as $$
    select l.id,l.version,l.title,l.excerpt,l.contact_instruction
    from app.leads l left join app.lead_preferences p on p.user_id=l.user_id and p.module=l.module
    where l.user_id=app.candidate_subject() and l.user_id=app.current_workspace()
        and not (app.get_automation_settings()).discovery_paused
        and l.module=target_module and (target_id is null or l.id=target_id)
        and l.state in ('new','saved') and l.decision='matched' and l.availability<>'closed'
        and (l.expires_at is null or l.expires_at>statement_timestamp())
        and l.preference_version=coalesce(p.version,1) and cardinality(l.review_flags)=0
        and l.contact_instruction in ('proposal','public_reply','private_reply','unspecified')
        and l.excerpt is not null and l.content_digest is not null and not l.id=any(skipped)
        and skill_hash ~ '^[0-9a-f]{64}$' and l.ai_review->>'skills_digest' is distinct from skill_hash
        and exists(select from app.lead_origins o
            join app.discovery_sources s on s.user_id=o.user_id and s.id=o.source_id and s.module=l.module
            where o.user_id=l.user_id and o.lead_id=l.id and o.content_digest=l.content_digest
                and s.method='browser' and not s.simulated and s.enabled and s.platform=l.module
                and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp()))
    order by l.priority desc,l.first_matched_at desc nulls last,l.id desc limit 1
$$;

create function app.save_lead_analysis(target_module text, target_id uuid, expected_version bigint, assessment jsonb)
returns boolean language plpgsql security definer set search_path=pg_catalog
as $$
begin
    update app.leads l set ai_review=assessment || jsonb_build_object('analyzed_at', statement_timestamp())
    where l.user_id=app.candidate_subject() and l.id=target_id and l.version=expected_version
        and exists(select from app.lead_for_analysis(target_module,assessment->>'skills_digest','{}',target_id));
    return found;
end;
$$;
alter function app.lead_for_analysis(text,text,uuid[],uuid) owner to ojt_lead_control_executor;
alter function app.save_lead_analysis(text,uuid,bigint,jsonb) owner to ojt_lead_control_executor;
revoke execute on function app.lead_for_analysis(text,text,uuid[],uuid),
    app.save_lead_analysis(text,uuid,bigint,jsonb) from public;
grant execute on function app.lead_for_analysis(text,text,uuid[],uuid),
    app.save_lead_analysis(text,uuid,bigint,jsonb) to ojt_api;
revoke create on schema app from ojt_lead_control_executor;
revoke ojt_lead_control_executor from current_user;
commit;
