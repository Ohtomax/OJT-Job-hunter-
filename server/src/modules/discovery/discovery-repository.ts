import type { PoolClient } from "pg";
import { jobSearchPages } from "../../integrations/source-catalog.js";

export type Module = "jobs" | "freelancer" | "facebook";
export type RunStatus = "running" | "deferred" | "completed" | "partial" | "failed" | "cancelled" | "stopping";
export type Settings = { version: string; browser_mode: "background" | "visible"; discovery_paused: boolean };

const runFields = `r.id, r.source_id, s.name as source_name, s.module, s.method, s.simulated,
    case when r.finished_at is null and r.cancel_requested_at is not null then 'stopping' else r.status end as status,
    r.actual_browser_mode, r.started_at, r.finished_at, r.delivered_at, r.next_retry_at, s.next_due_at as next_check_at,
    r.reason, r.accepted_count, r.duplicate_count, r.incomplete_count, r.rejected_count,
    r.active_job_id is not null as worker_assigned`;

type Run = {
  id: string; source_id: string; source_name: string; module: Module; method: string;
  simulated: boolean; status: RunStatus; actual_browser_mode: Settings["browser_mode"] | null;
  started_at: Date; finished_at: Date | null; delivered_at: Date | null;
  next_retry_at: Date | null; next_check_at: Date | null; reason: string | null;
  accepted_count: number; duplicate_count: number; incomplete_count: number; rejected_count: number;
  worker_assigned: boolean;
};

type SourceRow = {
  id: string; version: string; module: Module; platform: string; method: string; name: string; scope: string;
  simulated: boolean; enabled: boolean; interval_minutes: number | null; next_check_at: Date | null;
  policy_unavailable: boolean; status: RunStatus | null; reason: string | null; last_attempt_at: Date | null;
  last_success_at: Date | null; last_delivery_at: Date | null; current_success: boolean;
  empty_result: boolean;
};

export type PageScope = { module?: Module; sourceId?: string; anchor?: string; limit: number };

const sourceFields = `s.id,s.version,s.module,s.platform,s.method,s.name,s.scope,s.simulated,s.enabled,s.interval_minutes,
    case when s.method='browser' and s.module='jobs' and latest.status='deferred'
      then coalesce(latest.next_retry_at,s.next_due_at) else s.next_due_at end as next_check_at,
    (s.reviewed_at > statement_timestamp() or coalesce(s.expires_at <= statement_timestamp(),false)) as policy_unavailable,
    latest.status,latest.reason,latest.started_at as last_attempt_at,observed.last_success_at,observed.last_delivery_at,
    coalesce(observed.current_success,false) as current_success,
    coalesce(latest.empty_result,false) as empty_result`;
const sourceActivity = `
    left join lateral (
      select status,reason,started_at,next_retry_at,
        status='completed' and accepted_count+duplicate_count+incomplete_count+rejected_count=0
          and s.method in ('api','html','browser') as empty_result from app.discovery_runs r
      where r.user_id=s.user_id and r.source_id=s.id and r.source_revision=s.version
      order by r.started_at desc,r.id desc limit 1
    ) latest on true
    left join lateral (
      select max(r.finished_at) filter (where r.status='completed') as last_success_at,
        max(r.delivered_at) as last_delivery_at,
        bool_or(r.source_revision=s.version and r.status='completed') as current_success
      from app.discovery_runs r where r.user_id=s.user_id and r.source_id=s.id
    ) observed on true`;

export function sourceProjection(row: SourceRow, restoreHold: boolean) {
  const { policy_unavailable: unavailable, current_success: success, status, ...fields } = row;
  const reason = !row.enabled ? null : restoreHold ? "restore_hold" : unavailable ? "source_review_unavailable" : row.reason;
  const pageBlocked = !row.simulated && row.method === "browser" && status === "failed" &&
    ["browser_login_required", "browser_challenge", "browser_layout_unavailable", "provider_authorization_required",
      "source_redirect_denied", "source_review_unavailable"].includes(reason ?? "");
  if (pageBlocked) fields.next_check_at = null;
  const health = !row.enabled ? "disabled" : restoreHold || unavailable || pageBlocked ? "blocked" : status === "running" ? "running"
    : status === "deferred" ? "deferred" : status === "failed" ? "error" : "ready";
  const coverage = row.simulated || status === "failed" ? "unverified" : status === "partial" ? "limited"
    : success && (row.method !== "alert" || row.last_delivery_at) ? "verified" : "unverified";
  const search = row.module === "jobs" && row.method === "browser" && !row.simulated
    ? jobSearchPages.find(board => board.platform === row.platform) : undefined;
  return { ...fields, version: Number(row.version), reason, health, coverage,
    ...(search && { search_url: search.index }) };
}

export async function listSources(db: PoolClient, scope: PageScope) {
  return (await db.query<SourceRow>(`select ${sourceFields} from app.discovery_sources s ${sourceActivity}
    where ($1::text is null or s.module=$1)
    and ($2::uuid is null or (s.name,s.id) > (
      select p.name,p.id from app.discovery_sources p where p.id=$2
    )) order by s.name,s.id limit $3`,
  [scope.module ?? null, scope.anchor ?? null, scope.limit])).rows;
}

export async function dashboardSources(db: PoolClient) {
  return (await db.query<SourceRow>(`select ${sourceFields} from app.discovery_sources s ${sourceActivity}
    order by s.module,s.name,s.id`)).rows;
}

export async function readSource(db: PoolClient, id: string) {
  return (await db.query<SourceRow>(`select ${sourceFields} from app.discovery_sources s ${sourceActivity}
    where s.id=$1`, [id])).rows[0];
}

export async function listRuns(db: PoolClient, scope: PageScope, active = false) {
  return (await db.query<Run>(`select ${runFields}
    from app.discovery_runs r join app.discovery_sources s on s.id=r.source_id and s.user_id=r.user_id
    where ($1::uuid is null or r.source_id=$1)
    and ($2::uuid is null or (r.started_at,r.id) < (
      select p.started_at,p.id from app.discovery_runs p where p.id=$2 and p.source_id=$1
    ))
    and (not $4::boolean or r.finished_at is null)
    order by r.started_at desc,r.id desc limit $3`,
  [scope.sourceId ?? null, scope.anchor ?? null, scope.limit, active])).rows;
}

export async function readAutomation(db: PoolClient, restoreHold: boolean) {
  const settings = (await db.query<Settings>("select version,browser_mode,discovery_paused from app.get_automation_settings()")).rows[0];
  const active = await listRuns(db, { limit: 100 }, true);
  const activity = await listRuns(db, { limit: 20 });
  const latest = (await db.query<{ last_completed_at: Date | null }>(
    "select max(finished_at) as last_completed_at from app.discovery_runs where status='completed'")).rows[0];
  const assigned = active.filter(({ worker_assigned }) => worker_assigned);
  // The launcher provisions one discovery worker for this workspace.
  const status = restoreHold ? "restore_hold" : settings.discovery_paused ? assigned.length ? "pausing" : "paused"
    : assigned.length ? "running" : "ready";
  return {
    ...settings, version: Number(settings.version), status, as_of: new Date(),
    active_worker_count: Number(assigned.length > 0), last_completed_at: latest.last_completed_at,
    visible_browser_available: assigned.some(run => run.actual_browser_mode === "visible"),
    active_runs: active, activity,
  };
}

export async function listBoardPostings(db: PoolClient, scope: PageScope) {
  return (await db.query<{ id: string; link: string }>(`select l.id,l.company as employer,l.title,l.listing_url as link,l.last_seen_at as received_at
    from app.listing_sources l join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
    where s.id=$1 and s.platform=l.platform and l.is_current and l.availability<>'closed'
      and l.last_seen_at>now()-interval '7 days' and (l.expires_at is null or l.expires_at>now())
      and ($2::uuid is null or (l.last_seen_at,l.id) < (
        select a.last_seen_at,a.id from app.listing_sources a where a.id=$2 and a.adapter_id=s.adapter_id
      )) order by l.last_seen_at desc,l.id desc limit $3`,
  [scope.sourceId, scope.anchor ?? null, scope.limit])).rows;
}

export async function listJobPreviews(db: PoolClient, scope: PageScope) {
  return (await db.query<{ id: string }>(`select p.id,p.employer,p.title,p.link,p.received_at,p.reason
    from app.job_alert_previews p where p.source_id=$1
    and ($2::uuid is null or (p.received_at,p.id) < (
      select a.received_at,a.id from app.job_alert_previews a where a.id=$2 and a.source_id=$1
    )) order by p.received_at desc,p.id desc limit $3`,
  [scope.sourceId, scope.anchor ?? null, scope.limit])).rows;
}
