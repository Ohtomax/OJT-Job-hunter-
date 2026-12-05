begin;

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
    a.created_at, coalesce(d.review_flags, '{}') as review_flags, a.hold_reason,
    o.first_seen_at as found_at, coalesce(s.listing_url, s.portal_url) as source_url, p.time_zone
from app.applications a join app.profiles p on p.user_id = a.user_id
join app.opportunities o on o.user_id = a.user_id and o.id = a.opportunity_id
-- Point lookup prevents large tenants from repeatedly scanning all their sources when row estimates are low.
join lateral (select selected.application_method, selected.listing_url, selected.portal_url
    from app.listing_sources selected
    where selected.user_id = a.user_id and selected.id = a.selected_source_id offset 0) s on true
left join app.drafts d on d.user_id = a.user_id and d.id = a.current_draft_id
left join lateral (select array_agg(distinct l.platform order by l.platform) as items from app.listing_sources l
    where l.user_id = a.user_id and l.opportunity_id = a.opportunity_id) platforms on true
left join lateral (select min(i.due_at) as instant from app.action_items i
    where i.user_id = a.user_id and i.application_id = a.id and not i.done) due on true;

commit;
