import type { PoolClient } from "pg";
import { cvExcerpts, type Options, type Rule } from "./search-session.js";

export async function searchOptions(db: PoolClient, live: boolean): Promise<Options> {
  const { rows: [profile] } = await db.query<{ id: string | null; full_name: string | null; structured_cv: unknown; paused: boolean }>(
    `select c.id,p.full_name,c.structured_cv,(app.get_automation_settings()).discovery_paused as paused
     from app.profiles p left join app.cv_versions c on c.user_id=p.user_id and c.id=p.active_cv_version_id
       and c.parse_state='ready' where p.user_id=app.current_workspace()`);
  const { rows: rules } = await db.query<Rule>(`select id,version::int,name,mode,target_titles,required_keywords,excluded_keywords,
    locations,work_modes,min_match_score,daily_email_cap from app.rules
    where enabled and user_id=app.current_workspace() order by name,id`);
  const connected = live && (await db.query(`select 1 from app.gmail_connections
    where user_id=app.current_workspace() and state='connected'`)).rowCount === 1;
  return { cv: profile?.id ?? null, evidence: cvExcerpts(profile?.structured_cv, profile?.full_name),
    rules, paused: profile?.paused ?? true, live: connected };
}
