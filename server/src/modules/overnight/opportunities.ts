import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { directJobLink } from "../../integrations/source-catalog.js";
import { safeText } from "../job-ai/search-session.js";
import type { CandidateJob } from "../job-ai/discovery-policy.js";
import { analysisConsent, type Candidate } from "../leads/lead-analysis.js";
import { scopedSources, type Claim, type OvernightStore, type Run } from "./store.js";

const eligibleJobs = `select d.id,d.digest,d.score,d.evidence,l.title,l.company,l.description,l.location,l.platform,
    l.listing_url as url,l.last_verified_at as verified_at
  from app.discovery_job_decisions d join app.listing_sources l on l.user_id=d.user_id and l.id=d.listing_id
  join sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id and s.version=l.board_revision
  where d.eligible and d.rule_id=$2 and d.rule_version=$3 and d.cv_version_id=$4 and d.score>=$5`;
const eligibleProjects = `select l.id,l.version::text,l.title,l.excerpt,l.contact_instruction,l.priority,l.ai_review,
    lead_source.link as url,case when l.availability='open' and lead_source.direct and not exists (
      select from app.discovery_runs newer where newer.user_id=l.user_id and newer.source_id=lead_source.source_id
        and newer.source_revision=lead_source.source_version and newer.status in ('completed','partial')
        and newer.started_at>lead_source.observed_at
    ) then lead_source.observed_at end as verified_at
  from app.leads l
  join lateral (select o.link,o.observed_at,o.source_id,s.version as source_version,s.adapter_id='freelancer_web' as direct
    from app.lead_origins o join sources s on s.user_id=o.user_id and s.id=o.source_id
    where o.user_id=l.user_id and o.lead_id=l.id and o.content_digest=l.content_digest and s.platform='freelancer'
          and o.observed_at>statement_timestamp()-interval '24 hours'
    order by o.observed_at desc,s.adapter_id='freelancer_web' desc,o.id limit 1) lead_source on true
  where l.user_id=app.current_workspace() and l.module='freelancer' and l.preference_version=$6 and l.availability<>'closed'
    and l.preference_version=coalesce((select p.version from app.lead_preferences p
      where p.user_id=l.user_id and p.module=l.module),1)
    and l.decision='matched' and l.state in ('new','saved') and cardinality(l.review_flags)=0
    and l.contact_instruction='proposal' and l.excerpt is not null and l.purge_at>statement_timestamp()
    and (l.expires_at is null or l.expires_at>statement_timestamp())`;
const scope = `with sources as (${scopedSources}), jobs as (${eligibleJobs}), projects as (${eligibleProjects})`;
function params(run: Run) {
  const s = run.settings;
  return [JSON.stringify(s.sources),s.rule,s.version,s.cv,s.minimum,s.freelanceVersion,run.id];
}
export type Job = CandidateJob & { previous: boolean };
export type Project = Candidate & { previous: boolean; url: string };
type Item = { id: string; title: string; company: string | null; platform: string; url: string; score: number | null;
  assessment: string | null; prepared: boolean; verified_at: Date | null; summary: string | null; gap: string | null;
  matches?: unknown; location?: string | null };
const projectLink = (link: string) => /^https:\/\/www\.freelancer\.com\/projects\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(link);

export function projectSkills(evidence: string[]) {
  const labels = new Set<string>();
  for (const line of evidence) {
    const label = /^My CV lists (.+)$/.exec(line)?.[1];
    if (label && analysisConsent.safeParse({consent:true,limit:1,skills:[...labels,label]}).success) labels.add(label);
  }
  const skills = [...labels].sort();
  return { skills, digest: createHash("sha256").update(JSON.stringify(skills)).digest("hex") };
}

export function screeningSuggestions(matches: unknown) {
  if (!Array.isArray(matches)) return [];
  return matches.flatMap((pair: unknown) => {
    if (!pair || typeof pair !== "object" || !("requirement" in pair) || !("evidence" in pair)) return [];
    const {requirement,evidence} = pair;
    if (typeof requirement !== "string" || typeof evidence !== "string" || !safeText(requirement) || !safeText(evidence)
        || !/^do you have (?:experience with|knowledge of) [\p{L}\p{N} .+#/-]{1,60}\?$/iu.test(requirement)) return [];
    return [{question:requirement,answer:evidence}];
  }).slice(0,3);
}

export function createOvernightOpportunities(store: OvernightStore) {
  async function collect(claim: Claim) {
    return store.tx(async db => {
      await store.fence(db,claim);
      await db.query(`${scope}, candidates as (
          select id as match_id,null::uuid as lead_id from (select id from jobs order by score desc,verified_at desc,id limit 100) j
          union all select null,id from (select id from projects order by priority desc,verified_at desc,id limit 100) p
        ), written as (insert into app.overnight_items(user_id,run_id,match_id,lead_id)
          select app.current_workspace(),$7,match_id,lead_id from candidates on conflict do nothing returning id)
        update app.overnight_cycles set found=(select count(*)::int from candidates),added=(select count(*)::int from written)
        where user_id=app.current_workspace() and run_id=$7 and id=$8`,[...params(claim.run),claim.cycle.id]);
    });
  }
  async function currentJob(db: PoolClient, claim: Claim, job: Job) {
    return !!(await db.query(`${scope} select 1 from jobs where id=$7 and digest=$8`,
      [...params(claim.run).slice(0,6),job.id,job.digest])).rowCount;
  }
  async function currentProject(db: PoolClient, claim: Claim, project: Project) {
    return !!(await db.query(`${scope} select 1 from projects where id=$7 and version=$8 and verified_at is not null`,
      [...params(claim.run).slice(0,6),project.id,project.version])).rowCount;
  }
  function nextJob(claim: Claim, roles: string[], evidence: string[], attempted: string[]) {
    return store.tx(async db => {
      await store.fence(db,claim,true);
      const selection = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
      return (await db.query<Job>(`${scope} select j.*,a.match_id is not null as previous
        from jobs j join app.overnight_items i on i.run_id=$7 and i.match_id=j.id and i.user_id=app.current_workspace()
        left join app.discovery_job_assessments a on a.user_id=i.user_id and a.match_id=j.id and a.digest=j.digest and a.selection_hash=$8
        where i.assessed_revision is distinct from j.digest and not(j.id=any($9::uuid[]))
        order by exists(select from unnest($10::text[]) role where lower(j.title) like '%'||lower(role)||'%') desc,
          j.score desc,j.verified_at desc,j.id limit 1`,[...params(claim.run),selection,attempted,roles])).rows[0];
    });
  }
  function nextProject(claim: Claim, skillHash: string, attempted: string[]) {
    return store.tx(async db => {
      await store.fence(db,claim,true);
      if (await store.preferences(db) !== claim.run.settings.freelanceVersion) return;
      const project = (await db.query<Project>(`${scope} select p.*,coalesce(p.ai_review->>'skills_digest'=$8,false) as previous
        from projects p join app.overnight_items i on i.run_id=$7 and i.lead_id=p.id and i.user_id=app.current_workspace()
        where p.verified_at is not null and i.assessed_revision is distinct from p.version and not(p.id=any($9::uuid[]))
        order by p.priority desc,p.verified_at desc,p.id limit 1`,[...params(claim.run),skillHash,attempted])).rows[0];
      return project && projectLink(project.url) ? project : undefined;
    });
  }
  async function saveJob(db: PoolClient, claim: Claim, job: Job, assessment: string, prepared: boolean) {
    await store.fence(db,claim,true);
    const result = await db.query(`${scope} update app.overnight_items i set assessment=$10,assessed_revision=$9,prepared=$11
      from jobs j where i.user_id=app.current_workspace() and i.run_id=$7 and i.match_id=j.id and j.id=$8 and j.digest=$9`,
    [...params(claim.run),job.id,job.digest,assessment,prepared]);
    if (!result.rowCount) throw new Error("Overnight job is no longer current.");
  }
  function existingJob(claim: Claim, job: Job, evidence: string[]) {
    return store.tx(async db => {
      await store.fence(db,claim,true);
      const digest = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
      const {rows:[prior]} = await db.query<{recommendation:string; prepared:boolean}>(`select recommendation,
        coalesce(assessment->>'letter_prepared'='true',false) as prepared
        from app.discovery_job_assessments where user_id=app.current_workspace() and match_id=$1 and digest=$2 and selection_hash=$3`,
      [job.id,job.digest,digest]);
      if (prior) await saveJob(db,claim,job,prior.recommendation,claim.run.settings.prepare && prior.prepared);
      return prior;
    });
  }
  function saveProject(claim: Claim, project: Project, digest: string, result?: {fit:string;draft:string}, valid = () => true) {
    return store.tx(async db => {
      await store.fence(db,claim,true);
      if (!valid() || await store.preferences(db) !== claim.run.settings.freelanceVersion) return;
      const scopeParams = params(claim.run).slice(0,6);
      const {rows:[current]} = await db.query<{version:string;ai_review:{fit:string;draft?:string;skills_digest:string} | null}>(
        `${scope} select version,ai_review from projects where id=$7 and version=$8 and verified_at is not null`,[...scopeParams,project.id,project.version]);
      if (!current) return;
      if (result) {
        const {rows:[saved]} = await db.query<{saved:boolean}>(`select app.save_lead_analysis('freelancer',$1,$2,$3) as saved`,
          [project.id,project.version,JSON.stringify({...result,draft:claim.run.settings.prepare && result.fit === "strong" ? result.draft : null,
            skills_digest:digest})]);
        if (!saved.saved) return;
      }
      const review = result ?? (current.ai_review?.skills_digest === digest ? current.ai_review : undefined);
      await db.query(`update app.overnight_items set assessment=$3,assessed_revision=$4,prepared=$5
        where user_id=app.current_workspace() and run_id=$1 and lead_id=$2`,
      [claim.run.id,project.id,review?.fit ?? "unavailable",(BigInt(project.version)+(result ? 1n : 0n)).toString(),
        claim.run.settings.prepare && !!review?.draft && review.fit === "strong"]);
      if (!valid()) throw new Error("Overnight project approval ended before commit.");
    });
  }
  function report(run: Run) {
    return store.tx(async db => {
      const end = run.finished_at ?? new Date(Math.min(Date.now(),+run.ends_at));
      const {rows:items} = await db.query<Item>(`${scope}, visible as (
        select j.id,j.title,j.company,j.platform,j.url,j.score,j.verified_at,j.location,0 as priority,
          case when i.assessed_revision=j.digest and a.digest=j.digest and a.recommendation=i.assessment then i.assessment end as assessment,
          i.prepared and coalesce(i.assessed_revision=j.digest and a.digest=j.digest and a.assessment->>'letter_prepared'='true',false) as prepared,
          case when a.digest=j.digest and i.assessed_revision=j.digest then a.assessment->>'summary' end as summary,
          case when a.digest=j.digest and i.assessed_revision=j.digest then a.assessment->>'gaps' end as gap,
          case when a.digest=j.digest and i.assessed_revision=j.digest then a.assessment->'matches' end as matches
        from jobs j join app.overnight_items i on i.run_id=$7 and i.match_id=j.id and i.user_id=app.current_workspace()
        left join app.discovery_job_assessments a on a.user_id=i.user_id and a.match_id=j.id and a.selection_hash=$8
        union all select p.id,p.title,null,'freelancer',p.url,null,p.verified_at,null,p.priority,
          case when p.verified_at is not null and i.assessed_revision=p.version and p.ai_review->>'fit'=i.assessment then i.assessment end,
          i.prepared and coalesce(p.verified_at is not null and i.assessed_revision=p.version and p.ai_review->>'fit'='strong'
            and p.ai_review->>'draft' is not null,false),
          case when p.verified_at is not null and i.assessed_revision=p.version then p.ai_review->>'rationale' end,
          case when p.verified_at is not null and i.assessed_revision=p.version then p.ai_review->>'gap' end,null
        from projects p join app.overnight_items i on i.run_id=$7 and i.lead_id=p.id and i.user_id=app.current_workspace())
        select * from visible order by prepared desc,score desc nulls last,
          case assessment when 'strong' then 3 when 'possible' then 2 when 'weak' then 0 else 1 end desc,
          priority desc,verified_at desc nulls last,id limit 200`,
      [...params(run),run.settings.selection]);
      const {rows:alerts} = await db.query<Item>(`with sources as (${scopedSources}), recent as (
        select distinct on(p.link) p.id,p.title,p.employer as company,s.platform,p.link as url,p.received_at
        from app.job_alert_previews p join sources s on s.user_id=p.user_id and s.id=p.source_id
        where s.module='jobs' and s.method='alert' and p.purge_at>statement_timestamp()
          and p.received_at between $2 and $3 order by p.link,p.received_at desc,p.id)
        select id,title,company,platform,url,null as score,null as assessment,false as prepared,null as verified_at,
          null as summary,null as gap
        from recent order by received_at desc,id limit 100`,[JSON.stringify(run.settings.sources),run.started_at,end]);
      const {rows:activity} = await db.query(`select s.name,s.platform,s.method,r.status,count(*)::int as checks,
        sum(r.accepted_count)::int as accepted,sum(r.duplicate_count)::int as duplicates,
        sum(r.incomplete_count)::int as incomplete,sum(r.rejected_count)::int as rejected
        from app.discovery_runs r join app.discovery_sources s on s.user_id=r.user_id and s.id=r.source_id
        join jsonb_to_recordset($1::jsonb) p(id uuid,version bigint) on p.id=r.source_id and p.version=r.source_revision
        where r.user_id=app.current_workspace() and not s.simulated and r.started_at>=$2 and r.finished_at<=$3
        group by s.name,s.platform,s.method,r.status order by s.platform,s.method,s.name,r.status`,
      [JSON.stringify(run.settings.sources),run.started_at,end]);
      const seen = new Set<string>();
      const visible = [...items,...alerts].filter(item => {
        if (!safeText(item.title) || seen.has(item.url) || !(item.platform === "freelancer" ? projectLink(item.url)
          : directJobLink(item.platform,item.url) === item.url)) return false;
        seen.add(item.url);
        return true;
      });
      return { activity, items:visible.map(({matches,...item})=> ({...item,
        screening:run.settings.prepare ? screeningSuggestions(matches) : []})), submissions:0 };
    });
  }
  return {collect,nextJob,nextProject,currentJob,currentProject,saveJob,existingJob,saveProject,report};
}
