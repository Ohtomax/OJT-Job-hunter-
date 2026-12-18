import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { directJobLink } from "../../integrations/source-catalog.js";
import { groundedLetter } from "../applications/chatgpt-router.js";
import { assessmentInput, type CandidateJob } from "./discovery-policy.js";
import { cvExcerpts, safeText } from "./search-session.js";

type LetterRow = CandidateJob & {
  url: string; platform: string; company: string; score: number; matches: unknown;
  selection_hash: string; valid_until: Date;
};
const matches = z.array(z.strictObject({ evidence: z.string().max(340), requirement: z.string().max(360) })).min(1).max(5);

// Generate locally from approved quotations. Never store a signed letter in discovery history.
export async function readDiscoveryLetters(db: PoolClient, user: string, id?: string) {
  const { rows: [profile] } = await db.query<{ cv: unknown; id: string; full_name: string | null }>(
    `select c.id,c.structured_cv as cv,p.full_name from app.profiles p
      join app.cv_versions c on c.user_id=p.user_id and c.id=p.active_cv_version_id
      where p.user_id=$1 and c.parse_state='ready' and not (app.get_automation_settings()).discovery_paused`, [user]);
  if (!profile) return [];
  const available = new Set(cvExcerpts(profile.cv,profile.full_name));
  const { rows } = await db.query<LetterRow>(`select d.id,d.digest,d.score,d.evidence,l.listing_url as url,
      l.platform,l.company,l.title,l.description,l.location,a.assessment->'matches' as matches,a.selection_hash,
      least(l.expires_at,s.expires_at,l.last_verified_at+interval '24 hours',l.last_seen_at+interval '24 hours') as valid_until
    from app.discovery_job_assessments a
    join app.discovery_job_decisions d on d.user_id=a.user_id and d.id=a.match_id and d.digest=a.digest
    join app.rules r on r.user_id=d.user_id and r.id=d.rule_id and r.version=d.rule_version and r.enabled
    join app.listing_sources l on l.user_id=d.user_id and l.id=d.listing_id
    join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
    where a.user_id=$1 and d.cv_version_id=$2 and ($3::uuid is null or d.id=$3)
      and d.eligible and d.score>=greatest(70,r.min_match_score) and a.recommendation='recommend'
      and a.assessment->'letter_prepared'='true'::jsonb and s.suspended_reason is null and s.method='browser'
      and s.adapter_id in ('linkedin_web_ph','jobstreet_web_ph') and not (app.get_automation_settings()).discovery_paused
    order by a.assessed_at desc,d.id limit 50`, [user,profile.id,id ?? null]);
  return rows.flatMap(row => {
    const parsed = matches.safeParse(row.matches);
    if (!parsed.success || !safeText(row.company) || directJobLink(row.platform,row.url) !== row.url) return [];
    const lines = [...new Set(parsed.data.map(match => match.evidence))];
    if (!lines.every(text => available.has(text))) return [];
    const input = assessmentInput(row,lines);
    if (!input || !parsed.data.every(match => input.pairs.some(pair =>
      pair.evidence === match.evidence && pair.requirement === match.requirement))) return [];
    const letter = groundedLetter({ cv:profile.cv, full_name:profile.full_name, baseline:null, requires_distinct_vacancy:false,
      source:{ title:row.title, company:row.company, description:row.description, application_method:"external_portal", instructions:{} } },lines);
    if (!letter || row.valid_until.getTime() <= Date.now()) return [];
    const revision = createHash("sha256").update(JSON.stringify([row.digest,row.selection_hash,letter])).digest("hex");
    return [{ id:row.id, url:row.url, title:row.title, company:row.company, score:row.score,
      revision, letter, valid_until:row.valid_until }];
  });
}
