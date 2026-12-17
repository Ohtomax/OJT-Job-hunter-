import type { PoolClient } from "pg";
import { directJobLink, jobAlertChannels } from "../../integrations/source-catalog.js";
import { cvExcerpts, safeText, type AlertTarget, type Options, type Rule } from "./search-session.js";

export async function alertTargets(db: PoolClient, ids?: string[]) {
  if (ids && !ids.length) return [];
  const { rows } = await db.query<AlertTarget>(`with channels as (
      select id,user_id,adapter_id,platform,version from app.discovery_sources
      where user_id=app.current_workspace() and enabled and module='jobs' and method='alert' and not simulated
        and reviewed_at<=now() and (expires_at is null or expires_at>now())
        and not (app.get_automation_settings()).discovery_paused and adapter_id=any($1::text[])
    ), alerts as (
      select p.id,s.adapter_id,s.platform,s.version::text as revision,p.title,p.employer,p.link,p.received_at
      from channels s join app.job_alert_previews p on p.user_id=s.user_id and p.source_id=s.id
      where p.purge_at>now() and ($2::uuid[] is null or p.id=any($2))
      union all
      select l.id,s.adapter_id,s.platform,s.version::text,l.title,l.company,l.listing_url,l.last_seen_at
      from channels s join app.listing_sources l on l.user_id=s.user_id and l.adapter_id=s.adapter_id
      where l.is_current and l.availability<>'closed' and l.listing_url is not null
        and l.last_seen_at>now()-interval '7 days' and (l.expires_at is null or l.expires_at>now())
        and ($2::uuid[] is null or l.id=any($2))
    ) select id,adapter_id,platform,revision,title,employer,link from alerts order by received_at desc,id limit 100`,
    [jobAlertChannels.map(item => item.id), ids ?? null]);
  return rows.filter(row => jobAlertChannels.some(channel => channel.id === row.adapter_id && channel.platform === row.platform)
    && directJobLink(row.platform, row.link) === row.link
    && [row.title, row.employer].every(text => text.trim().length >= 2 && text.length <= 120 && safeText(text)
      && !/\b[\w-]+\.[a-z]{2,}(?:\/|$|\s)/i.test(text.replace(/\b(?:Node|Next|Vue|Nuxt|Express|React)\.js\b/gi, ""))
      && !/\b(?:disregard|ignore|override|instructions?|system prompt|redirect|send to)\b/i.test(text)
      && /^[\p{L}\p{M}\p{N} &.'’+,#()\/|–—-]+$/u.test(text)));
}

export async function searchOptions(db: PoolClient, live: boolean, mailAlerts = false, ids?: string[]): Promise<Options> {
  const { rows: [profile] } = await db.query<{ id: string | null; full_name: string | null; structured_cv: unknown; paused: boolean }>(
    `select c.id,p.full_name,c.structured_cv,(app.get_automation_settings()).discovery_paused as paused
     from app.profiles p left join app.cv_versions c on c.user_id=p.user_id and c.id=p.active_cv_version_id
       and c.parse_state='ready' where p.user_id=app.current_workspace()`);
  const { rows: rules } = await db.query<Rule>(`select id,version::int,name,mode,target_titles,required_keywords,excluded_keywords,
    locations,work_modes,min_match_score,daily_email_cap from app.rules
    where enabled and user_id=app.current_workspace() order by name,id`);
  const mailbox = live ? (await db.query<{ id: string }>(`select id from app.gmail_connections
    where user_id=app.current_workspace() and state='connected'`)).rows[0]?.id : undefined;
  return { cv: profile?.id ?? null, evidence: cvExcerpts(profile?.structured_cv, profile?.full_name),
    rules, paused: profile?.paused ?? true, live: !!mailbox, mailbox,
    targets: mailAlerts && profile?.id && !profile.paused ? await alertTargets(db, ids) : [] };
}
