import type { PoolClient } from "pg";
import type { Module } from "../discovery/discovery-repository.js";

export type DigestCard = {
  module: Module; entity_id: string; event_at: string; title: string; state: string;
  source_names: string[]; simulated: boolean;
};
type Counts = { observed: number; matched: number; actions: number; incomplete: number;
  active: number; replied: number; won: number; lost: number; due: number };

type Snapshot = { items: DigestCard[]; counts: Record<Module, { live: Counts; simulated: Counts }> };
type Day = { date: string; time_zone: string; as_of: Date };

export async function dashboardDay(db: PoolClient, owner: string, requestedDate?: string) {
  const { rows: [day] } = await db.query<Day>(`select
    coalesce($2,to_char(now() at time zone time_zone,'YYYY-MM-DD')) as date,
    time_zone,now() as as_of from app.profiles where user_id=$1`, [owner, requestedDate ?? null]);
  return day;
}

export async function dashboardSnapshot(db: PoolClient, owner: string, day: Day, scope: {
  module?: Module; sourceId?: string; limit: number; anchor?: Pick<DigestCard, "event_at" | "module" | "entity_id">;
}) {
  const { rows: [snapshot] } = await db.query<Snapshot>(`with bounds as (
      select $2::date::timestamp at time zone $3 as starts_at,
        ($2::date+1)::timestamp at time zone $3 as ends_at,
        ((now() at time zone $3)::date+1)::timestamp at time zone $3 as current_day_end
    ), job_sources as materialized (
      select l.opportunity_id,min(l.first_seen_at) as observed_at,
        bool_and(coalesce(s.simulated,left(l.adapter_id,8)='fixture_')) as simulated,
        array_agg(distinct coalesce(s.name,l.platform)) as source_names
      from app.listing_sources l
      left join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
      where l.user_id=$1 and ($4::text is null or $4='jobs') and ($5::uuid is null or s.id=$5)
      group by l.opportunity_id
    ), lead_sources as (
      select o.lead_id,min(o.created_at) as observed_at,bool_and(s.simulated) as simulated,
        array_agg(distinct s.name) as source_names
      from app.lead_origins o join app.discovery_sources s on (s.user_id,s.id)=(o.user_id,o.source_id)
      where o.user_id=$1 and ($4::text is null or o.module=$4) and ($5::uuid is null or s.id=$5)
      group by o.lead_id
    ), due_applications as (
      select distinct i.application_id from app.action_items i,bounds
      where i.user_id=$1 and not i.done and i.due_at<bounds.current_day_end and ($4::text is null or $4='jobs')
    ), entities as materialized (
      select 'jobs' as module,a.id,o.company||' · '||o.title as title,a.workflow as state,
        j.observed_at,a.created_at as event_at,a.applied_at as action_at,j.source_names,
        j.simulated or coalesce(s.simulated,left(l.adapter_id,8)='fixture_',false) as simulated,
        a.applied_at is not null and coalesce(a.status_override,a.derived_status)='applied' as active,
        a.applied_at is not null and coalesce(a.status_override,a.derived_status) in ('replied','interview_invite','assessment') as replied,
        false as won,a.applied_at is not null and coalesce(a.status_override,a.derived_status) in ('rejected','withdrawn') as lost,
        d.application_id is not null as due
      from job_sources j join app.opportunities o on o.user_id=$1 and o.id=j.opportunity_id
      left join app.applications a on a.user_id=$1 and a.opportunity_id=j.opportunity_id
      left join app.listing_sources l on l.user_id=$1 and l.id=a.selected_source_id
      left join app.discovery_sources s on s.user_id=$1 and s.adapter_id=l.adapter_id
      left join due_applications d on d.application_id=a.id
      union all
      select l.module,l.id,l.title,l.state,s.observed_at,l.first_matched_at,l.action_at,s.source_names,
        s.simulated,l.state in ('bid_submitted','contacted'),l.state='replied',l.state='won',l.state='lost',
        l.follow_up_at<bounds.current_day_end
      from lead_sources s join app.leads l on l.user_id=$1 and l.id=s.lead_id cross join bounds
      where l.state<>'do_not_contact' and l.purge_at>now()
    ), observed_jobs as (
      select simulated,count(*)::int as observed from job_sources,bounds
      where observed_at>=starts_at and observed_at<ends_at group by simulated
    ), totals as (
      select module,simulated,
        count(*) filter(where observed_at>=starts_at and observed_at<ends_at)::int as observed,
        count(*) filter(where event_at>=starts_at and event_at<ends_at)::int as matched,
        count(*) filter(where action_at>=starts_at and action_at<ends_at)::int as actions,
        count(*) filter(where active)::int as active,count(*) filter(where replied)::int as replied,
        count(*) filter(where won)::int as won,count(*) filter(where lost)::int as lost,count(*) filter(where due)::int as due
      from entities,bounds group by module,simulated
    ), incomplete as (
      select s.module,s.simulated,sum(r.incomplete_count)::int as count
      from app.discovery_runs r join app.discovery_sources s on (s.user_id,s.id)=(r.user_id,r.source_id),bounds
      where r.user_id=$1 and r.delivered_at>=starts_at and r.delivered_at<ends_at
        and ($4::text is null or s.module=$4) and ($5::uuid is null or s.id=$5)
      group by s.module,s.simulated
    ), count_groups as (
      select m.module,jsonb_object_agg(case when k.simulated then 'simulated' else 'live' end,
        jsonb_build_object('observed',coalesce(case when m.module='jobs' then j.observed else t.observed end,0),
        'matched',coalesce(t.matched,0),'actions',coalesce(t.actions,0),'incomplete',coalesce(i.count,0),
        'active',coalesce(t.active,0),'replied',coalesce(t.replied,0),'won',coalesce(t.won,0),
        'lost',coalesce(t.lost,0),'due',coalesce(t.due,0))) as totals
      from (values ('jobs'),('freelancer'),('facebook')) m(module) cross join (values (false),(true)) k(simulated)
      left join totals t on (t.module,t.simulated)=(m.module,k.simulated)
      left join incomplete i on (i.module,i.simulated)=(m.module,k.simulated)
      left join observed_jobs j on j.simulated=k.simulated
      group by m.module
    ), digest as (
      select module,id as entity_id,to_char(event_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as event_at,
        title,state,source_names,simulated
      from entities,bounds where event_at>=starts_at and event_at<ends_at
        and ($6::timestamptz is null or (entities.event_at,module,id)<($6,$7::text,$8::uuid))
      order by entities.event_at desc,module desc,id desc limit $9
    )
    select (select jsonb_object_agg(module,totals) from count_groups) as counts,
      coalesce((select jsonb_agg(digest order by event_at desc,module desc,entity_id desc) from digest),'[]') as items`,
  [owner, day.date, day.time_zone, scope.module ?? null, scope.sourceId ?? null,
    scope.anchor?.event_at ?? null, scope.anchor?.module ?? null, scope.anchor?.entity_id ?? null, scope.limit]);
  return snapshot;
}
