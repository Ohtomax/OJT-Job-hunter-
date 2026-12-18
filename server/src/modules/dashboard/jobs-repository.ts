import type { PoolClient } from "pg";
import { directJobLink, jobAlertChannels, jobSearchPages } from "../../integrations/source-catalog.js";

const adapters = [...jobAlertChannels, ...jobSearchPages].map(source => source.id);

// A preview may later arrive through a richer method. Preserve attribution, but
// count the vacancy once and use only the current decision to show a score.
const opportunities = `with channels as (
    select id,adapter_id,platform,method,name from app.discovery_sources
    where user_id=$1 and adapter_id=any($2::text[]) and module='jobs' and not simulated
  ), previews as not materialized (
    select p.id,p.link,p.title,p.employer,p.received_at,p.reason,p.duplicate_count,p.source_id,s.platform,s.method,s.name
    from app.job_alert_previews p join channels s on s.id=p.source_id
    where p.user_id=$1 and p.purge_at>now()
  ), origins as not materialized (
    select l.listing_url,s.id as source_id,s.method,s.name
    from app.listing_sources l join channels s on s.adapter_id=l.adapter_id and s.platform=l.platform
    where l.user_id=$1 and l.listing_url is not null
    union all
    select link,source_id,method,name from previews
  ), jobs as (
    select d.id,l.platform,l.title,l.company,d.listing_url,l.description,l.work_mode,l.location,
      l.employment_type,l.salary,l.experience,l.posted_at,l.expires_at,l.last_verified_at,l.availability,
      d.effective_status as status,d.effective_reason as reason,d.eligible,
      case when d.invalid_reason is null then d.score end as score,
      case when d.invalid_reason is null then nullif(d.evidence,'{}'::jsonb) end as evidence,
      d.rule_id,d.rule_version,d.notice_at,d.read_at,d.duplicate_count,
      d.first_seen_at,d.last_seen_at,a.recommendation,a.assessed_at,a.assessment,
      case when d.eligible then coalesce(a.recommendation,'pending') else 'ineligible' end as ai_state,
      case when l.availability='closed' or d.effective_status='expired' then 'expired'
        when l.availability='open' and l.last_verified_at>now()-interval '24 hours'
          and coalesce(d.invalid_reason,'') not in ('source_disabled','source_revision_changed','stale_evidence')
          and s.method='browser' then 'verified' else 'unverified' end as verification
    from app.discovery_job_decisions d
    join app.listing_sources l on l.user_id=$1 and l.id=d.listing_id
    join channels s on s.adapter_id=l.adapter_id and s.platform=l.platform
    left join app.discovery_job_assessments a on a.user_id=$1 and a.match_id=d.id and a.digest=d.digest and d.eligible
    where d.user_id=$1
    union all
    select p.id,p.platform,p.title,p.employer,p.link,null,null,null,null,null,null,null,null,null,'unknown',
      'incomplete',p.reason,false,null,null,null,null,null,null,p.duplicate_count,p.received_at,p.received_at,null,null,null,
      'ineligible','unverified'
    from previews p where not exists (
      select 1 from app.discovery_job_matches m where m.user_id=$1 and m.listing_url=p.link
    )
  )`;

// Expand attribution only on the requested page. The URL indexes also cover
// ties where two methods delivered the same posting in different orders.
const attribution = `cross join lateral (
  select array_agg(distinct method order by method) as methods,array_agg(distinct name order by name) as sources
  from origins where origins.listing_url=job.listing_url
) channel`;

export async function jobMetrics(db: PoolClient, owner: string, day: { date: string; time_zone: string }, sourceId?: string) {
  return (await db.query(`${opportunities}
    select count(*)::int as retained,
      count(*) filter(where (first_seen_at at time zone $4)::date=$3::date)::int as first_seen,
      count(*) filter(where eligible)::int as qualified,
      count(*) filter(where ai_state='pending')::int as pending,
      count(*) filter(where ai_state='recommend')::int as recommended,
      count(*) filter(where status='incomplete')::int as incomplete,
      count(*) filter(where verification='expired')::int as expired,
      coalesce(sum(duplicate_count),0)::int as duplicates,
      count(*) filter(where eligible and notice_at is not null and read_at is null)::int as unread
    from jobs where ($5::uuid is null or listing_url in (select listing_url from origins where source_id=$5))`,
  [owner, adapters, day.date, day.time_zone, sourceId ?? null])).rows[0];
}

const score = "coalesce(-score,1)";
const firstSeen = "(-extract(epoch from first_seen_at)*1000000)::bigint";
const aiRank = "case ai_state when 'recommend' then 0 when 'review' then 1 when 'pending' then 2 else 3 end";
const sortKeys = {
  rank: `array[(not eligible)::int,${score},${aiRank},
    case when evidence->'preferred_location'='true'::jsonb then 0 else 1 end,
    case when evidence->'flexible'='true'::jsonb then 0 else 1 end,
    (-extract(epoch from coalesce(posted_at,first_seen_at))*1000000)::bigint]`,
  score: `array[${score}]`, date: `array[${firstSeen}]`, company: "array[]::bigint[]", title: "array[]::bigint[]",
  ai: `array[case when ai_state='pending' then -1 else ${aiRank} end,${score}]`,
  notice: "array[(-extract(epoch from notice_at)*1000000)::bigint]",
};

type Filters = {
  sort: keyof typeof sortKeys; limit: number; source_id?: string; q?: string; platform?: string;
  method?: string; verification?: string; work_mode?: string; employment_type?: string;
  min_score?: number; date?: string; ai_state?: string; status?: string; unread?: "true" | "false";
};
export type JobAnchor = { keys: string[]; label: string; id: string };
type JobRecord = { id: string; platform: string; listing_url: string };
type Result = JobRecord & { keys: string[]; label: string };
const summary = `id,platform,title,company,listing_url,work_mode,location,employment_type,salary,posted_at,
  status,reason,verification,score,ai_state,first_seen_at,last_seen_at,
  case when eligible then notice_at end as notice_at,case when eligible then read_at end as read_at`;

function safeLink<T extends JobRecord>(record: T) {
  return { ...record, listing_url: directJobLink(record.platform, record.listing_url) ?? null };
}

export async function listJobs(db: PoolClient, owner: string, zone: string, filters: Filters, anchor?: JobAnchor) {
  const { sort, limit } = filters;
  const label = sort === "company" ? "lower(company)" : sort === "title" ? "lower(title)" : "''::text";
  const { rows } = await db.query<Result>(`${opportunities}, filtered as (
    select ${summary},(${sortKeys[sort]})::bigint[] as keys,${label} as label from jobs
    where (($3::uuid is null and $6::text is null) or listing_url in (
        select listing_url from origins where ($3::uuid is null or source_id=$3) and ($6::text is null or method=$6)
      ))
      and ($4::text is null or strpos(lower(concat_ws(' ',title,company,description)),lower($4))>0)
      and ($5::text is null or platform=$5)
      and ($7::text is null or verification=$7)
      and ($8::text is null or coalesce(work_mode,'unknown')=$8)
      and ($9::text is null or coalesce(employment_type,'unknown')=$9)
      and ($10::int is null or score>=$10)
      and ($11::date is null or (first_seen_at at time zone $12)::date=$11)
      and ($13::text is null or ai_state=$13) and ($14::text is null or status=$14)
      and (not $15::boolean or (eligible and notice_at is not null and (not $16::boolean or read_at is null)))
    ), page as (
      select * from filtered where $17::uuid is null or (keys,label,id)>($18::bigint[],$19::text,$17)
      order by keys,label,id limit $20
    )
    select job.*,channel.* from page job ${attribution} order by keys,label,id`,
  [owner, adapters, filters.source_id, filters.q, filters.platform, filters.method, filters.verification,
    filters.work_mode, filters.employment_type, filters.min_score, filters.date, zone, filters.ai_state,
    filters.status, sort === "notice", filters.unread === "true", anchor?.id, anchor?.keys, anchor?.label, limit + 1]);
  const last = rows.at(limit - 1);
  return {
    items: rows.slice(0, limit).map(({ keys, label, ...job }) => safeLink(job)),
    next: rows.length > limit && last ? { keys: last.keys, label: last.label, id: last.id } : null,
  };
}

export async function readJob(db: PoolClient, owner: string, id: string) {
  const { rows: [job] } = await db.query<JobRecord>(`${opportunities}
    select ${summary},channel.*,description,experience,expires_at,last_verified_at,availability,
      evidence,rule_version,assessed_at,assessment,
      (select name from app.rules r where r.user_id=$1 and r.id=job.rule_id) as rule_name,
      exists(select 1 from jobs other where other.platform<>job.platform
        and lower(other.company)=lower(job.company) and lower(other.title)=lower(job.title)) as possible_duplicate
    from jobs job ${attribution} where id=$3`, [owner, adapters, id]);
  return job && safeLink(job);
}

export async function readNotice(db: PoolClient, owner: string, id: string) {
  return (await db.query<{ id: string; read_at: Date }>(`update app.discovery_job_matches m
    set read_at=coalesce(m.read_at,now()) where m.user_id=$1 and m.id=$2 and m.notice_at is not null
    and exists(select 1 from app.discovery_job_decisions d where d.user_id=$1 and d.id=m.id and d.eligible)
    returning m.id,m.read_at`, [owner, id])).rows[0];
}
