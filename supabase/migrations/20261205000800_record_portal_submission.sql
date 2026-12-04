begin;

grant ojt_review_executor to current_user with admin option;
grant create on schema app to ojt_review_executor;
grant update (applied_at, derived_status, status_override) on app.applications to ojt_review_executor;
grant select (attempt_no, rejection_history) on app.dispatches to ojt_review_executor;

create function app.record_portal_submission(application_id uuid, expected bigint)
returns text
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
    candidate uuid := app.candidate_subject();
    application app.applications;
begin
    select a.* into application from app.applications a where a.user_id=candidate and a.id=application_id for update;
    if not found then return 'missing'; end if;
    if application.version<>expected then return 'version'; end if;
    if application.workflow<>'portal_ready' or not exists (
        select from app.drafts d where d.user_id=candidate and d.application_id=application.id and d.id=application.current_draft_id
            and d.source_id=application.selected_source_id and d.source_snapshot->>'application_method'='external_portal'
            and coalesce(d.source_snapshot->>'portal_url',d.source_snapshot->>'listing_url') like 'https://%'
            and nullif(btrim(d.cover_letter_text),'') is not null
    ) or exists (select from app.dispatches d where d.user_id=candidate and d.application_id=application.id
        and (d.state<>'nonaccepted' or jsonb_array_length(d.rejection_history)<>d.attempt_no)) then return 'state'; end if;

    update app.applications a set workflow='portal_submitted',derived_status='applied',status_override=null,
        applied_at=clock_timestamp(),hold_reason=null,approved_draft_id=null where a.user_id=candidate and a.id=application.id;
    return 'ok';
end;
$$;

alter function app.record_portal_submission(uuid,bigint) owner to ojt_review_executor;
revoke execute on function app.record_portal_submission(uuid,bigint) from public;
grant execute on function app.record_portal_submission(uuid,bigint) to ojt_api;
revoke create on schema app from ojt_review_executor;
revoke ojt_review_executor from current_user;

create or replace view app.application_rows with (security_invoker = true) as
select a.user_id, a.id, a.version, o.company, o.title as role,
    coalesce(platforms.items, '{}') as platforms,
    case when a.workflow='portal_submitted' then 'external_portal' else s.application_method end as method,
    a.rule_id, a.match_score, a.workflow as workflow_state, coalesce(a.status_override, a.derived_status) as status,
    a.status_override, a.applied_at, due.instant as follow_up_due_at,
    case when due.instant is null then 'none'
        when (due.instant at time zone p.time_zone)::date < (statement_timestamp() at time zone p.time_zone)::date then 'overdue'
        when (due.instant at time zone p.time_zone)::date = (statement_timestamp() at time zone p.time_zone)::date then 'today'
        else 'upcoming' end as due,
    a.created_at, coalesce(d.review_flags, '{}') as review_flags, a.hold_reason
from app.applications a join app.profiles p on p.user_id = a.user_id
join app.opportunities o on o.user_id = a.user_id and o.id = a.opportunity_id
join app.listing_sources s on s.user_id = a.user_id and s.id = a.selected_source_id
left join app.drafts d on d.user_id = a.user_id and d.id = a.current_draft_id
left join lateral (select array_agg(distinct l.platform order by l.platform) as items from app.listing_sources l
    where l.user_id = a.user_id and l.opportunity_id = a.opportunity_id) platforms on true
left join lateral (select min(i.due_at) as instant from app.action_items i
    where i.user_id = a.user_id and i.application_id = a.id and not i.done) due on true;

commit;
