import type { PoolClient } from "pg";
import { jobAlertChannels, jobSearchPages } from "../../integrations/source-catalog.js";

export type Module = "jobs" | "freelancer" | "facebook";
export type RunStatus = "running" | "deferred" | "completed" | "partial" | "failed" | "cancelled" | "stopping";
export type Settings = { version: string; browser_mode: "background" | "visible"; discovery_paused: boolean };

const runFields = `r.id, r.source_id, s.name as source_name, s.module, s.method, s.simulated,
    case when r.finished_at is null and r.cancel_requested_at is not null then 'stopping' else r.status end as status,
    r.actual_browser_mode, r.started_at, r.finished_at, r.delivered_at, r.next_retry_at,
    greatest(s.next_due_at,s.provider_cooldown_until) as next_check_at,
    r.source_revision, r.diagnostics, r.reason, r.accepted_count, r.duplicate_count, r.incomplete_count, r.rejected_count,
    r.active_job_id is not null as worker_assigned`;

type Diagnostics = {
  stage: string; http_status: number | null; cards: number; details: number;
  parser: string; skipped: number; barrier: string | null;
};

type Run = {
  id: string; source_id: string; source_name: string; module: Module; method: string;
  simulated: boolean; status: RunStatus; actual_browser_mode: Settings["browser_mode"] | null;
  started_at: Date; finished_at: Date | null; delivered_at: Date | null;
  next_retry_at: Date | null; next_check_at: Date | null; reason: string | null;
  accepted_count: number; duplicate_count: number; incomplete_count: number; rejected_count: number;
  worker_assigned: boolean; source_revision: string; diagnostics: Diagnostics | null;
};

type SourceRow = {
  id: string; version: string; module: Module; platform: string; method: string; name: string; scope: string;
  simulated: boolean; enabled: boolean; interval_minutes: number | null; next_check_at: Date | null;
  policy_unavailable: boolean; status: RunStatus | null; reason: string | null; last_attempt_at: Date | null;
  last_success_at: Date | null; last_delivery_at: Date | null; current_success: boolean;
  adapter_id: string; suspended_reason: string | null; discovery_paused: boolean; rules_enabled: boolean;
  last_listing_at: Date | null; verified_listing: boolean; rejected_count: number; incomplete_count: number;
  discovered_count: number; qualified_count: number; handoff_checked_at: Date | null; handoff_reason: string | null;
  empty_result: boolean; diagnostics: Diagnostics | null;
  provider_cooldown_until: Date | null; last_accepted_count: number | null;
};

export type PageScope = { module?: Module; sourceId?: string; anchor?: string; limit: number };

const sourceFields = `s.id,s.version,s.adapter_id,s.suspended_reason,s.module,s.platform,s.method,s.name,s.scope,s.simulated,s.enabled,s.interval_minutes,
    greatest(s.provider_cooldown_until,case when s.method='browser' and s.module='jobs' and latest.status='deferred'
      then coalesce(latest.next_retry_at,s.next_due_at) else s.next_due_at end) as next_check_at,
    s.provider_cooldown_until,latest.accepted_count as last_accepted_count,
    (s.reviewed_at > statement_timestamp() or coalesce(s.expires_at <= statement_timestamp(),false)) as policy_unavailable,
    (select (app.get_automation_settings()).discovery_paused) as discovery_paused,
    exists(select from app.rules where enabled) as rules_enabled,
    s.handoff_checked_at,s.handoff_reason,latest.diagnostics,observed.incomplete_count,observed.rejected_count,
    coalesce(evidence.discovered_count,0) as discovered_count,coalesce(evidence.qualified_count,0) as qualified_count,
    evidence.last_listing_at,coalesce(evidence.verified_listing,false) as verified_listing,
    latest.status,latest.reason,latest.started_at as last_attempt_at,observed.last_success_at,observed.last_delivery_at,
    coalesce(observed.current_success,false) as current_success,
    coalesce(latest.empty_result,false) as empty_result`;
const sourceActivity = `
    left join lateral (
      select status,reason,started_at,next_retry_at,diagnostics,accepted_count,
        status='completed' and accepted_count+duplicate_count+incomplete_count+rejected_count=0
          and s.method in ('api','html','browser') as empty_result from app.discovery_runs r
      where r.user_id=s.user_id and r.source_id=s.id and r.source_revision=s.version
      order by r.started_at desc,r.id desc limit 1
    ) latest on true
    left join lateral (
      select max(r.finished_at) filter (where r.status='completed') as last_success_at,
        max(r.delivered_at) as last_delivery_at,
        coalesce(sum(r.incomplete_count),0)::int as incomplete_count,coalesce(sum(r.rejected_count),0)::int as rejected_count,
        bool_or(r.source_revision=s.version and r.status='completed') as current_success
      from app.discovery_runs r where r.user_id=s.user_id and r.source_id=s.id
        and (r.source_revision=s.version or s.adapter_id not in ('linkedin_web_ph','jobstreet_web_ph','linkedin_mail_ph','jobstreet_mail_ph'))
    ) observed on true
    left join (
      select l.user_id,l.adapter_id,l.board_revision,max(l.last_seen_at) as last_listing_at,
        count(distinct l.listing_url)::int as discovered_count,
        count(distinct l.listing_url) filter (where d.eligible)::int as qualified_count,
        bool_or(l.last_verified_at>now()-interval '24 hours' and l.availability='open'
          and (l.expires_at is null or l.expires_at>now())) as verified_listing
      from app.listing_sources l
      left join app.discovery_job_decisions d on d.user_id=l.user_id and d.listing_id=l.id
      where l.user_id=(select app.candidate_subject()) and l.board_revision is not null and l.is_current
      group by l.user_id,l.adapter_id,l.board_revision
    ) evidence on evidence.user_id=s.user_id and evidence.adapter_id=s.adapter_id and evidence.board_revision=s.version`;

function boardState(row: SourceRow, reason: string | null, blocked: boolean, coolingDown: boolean) {
  if (!row.enabled) return "disabled";
  if (blocked) return "blocked";
  if (row.discovery_paused || reason === "no_enabled_rule") return "paused";
  if (coolingDown) return row.status === "partial" ? "partial" : "backoff";
  if (row.status === "running") return "running";
  if (row.status === "deferred") return "backoff";
  if (row.status === "failed" || row.handoff_reason) return "stale";
  const now = Date.now();
  if (row.method === "alert") {
    if (row.handoff_checked_at && now - row.handoff_checked_at.getTime() > 180_000) return "stale";
    if (row.status === "partial") return "partial";
    if (!row.last_delivery_at) return "waiting";
    return now - row.last_delivery_at.getTime() > 8 * 86_400_000 ? "stale" : "receiving";
  }
  if (row.next_check_at && now - row.next_check_at.getTime() > 180_000) return "stale";
  if (row.status === "partial") return "partial";
  return row.empty_result ? "empty" : "scheduled";
}

function recovery(state: string, reason: string | null, alert: boolean) {
  if (reason === "restore_hold") return "Complete the local restore review before resuming discovery.";
  if (state === "blocked") {
    if (reason === "browser_confinement_unavailable" || reason === "display_unavailable")
      return "Check the local browser and sandbox before reviewing this source.";
    return "Review permission and the failed stage. Leave this scan disabled until the cause is resolved.";
  }
  if (reason === "no_enabled_rule") return "Enable a matching rule to schedule this scan.";
  if (state === "paused") return "Resume discovery in Automation Center.";
  if (state === "waiting" || (state === "stale" && alert))
    return "Check the saved search email setting, Apple Mail rule and local intake. Delivery is unconfirmed.";
  if (state === "partial") return alert ? "Check the incomplete or rejected notification counts." : "Review skipped cards and the last scan.";
  if (state === "stale") return "Check the worker and last run before changing the source.";
  if (state === "backoff") return "Wait for the scheduled retry.";
  if (state === "scheduled") return "The local worker checks due sources every minute.";
  return null;
}

export function sourceProjection(row: SourceRow, restoreHold: boolean) {
  const { policy_unavailable: unavailable, current_success: success, status, adapter_id: adapter,
    suspended_reason: block, discovery_paused: paused, rules_enabled: rules, verified_listing: verified, ...fields } = row;
  const search = jobSearchPages.find(board => board.id === adapter);
  const board = !row.simulated && row.module === "jobs" && (search || jobAlertChannels.some(item => item.id === adapter));
  const coolingDown = !!search && !!row.provider_cooldown_until && row.provider_cooldown_until.getTime() > Date.now();
  const pageBlocked = !!block || (!row.simulated && row.method === "browser" && status === "failed" &&
    ["browser_login_required", "browser_challenge", "browser_layout_unavailable", "provider_authorization_required",
      "source_redirect_denied", "source_review_unavailable"].includes(row.reason ?? ""));
  const reason = !row.enabled ? null : restoreHold ? "restore_hold" : unavailable ? "source_review_unavailable"
    : block ?? (board && search && !rules && !pageBlocked ? "no_enabled_rule"
      : coolingDown && !pageBlocked ? "provider_throttled" : row.handoff_reason ?? row.reason);
  const blocked = restoreHold || unavailable || pageBlocked;
  if (blocked || !row.enabled || (board && (paused || reason === "no_enabled_rule"))) fields.next_check_at = null;
  const health = !row.enabled ? "disabled" : blocked ? "blocked" : coolingDown ? "deferred" : status === "running" ? "running"
    : status === "deferred" ? "deferred" : status === "failed" ? "error" : "ready";
  const state = boardState(row, reason, blocked, coolingDown);
  const channelCoverage = verified && !blocked && status !== "partial" ? "verified"
    : row.last_listing_at ? "limited" : "unverified";
  const coverage = board ? channelCoverage : row.simulated || status === "failed" ? "unverified"
    : status === "partial" ? "limited" : success && (row.method !== "alert" || row.last_delivery_at) ? "verified" : "unverified";
  return { ...fields, version: Number(row.version), reason, health, coverage,
    ...(board && { operating_state: state, recovery_action: coolingDown && (state === "backoff" || state === "partial")
      ? "The provider rate-limited this source. The scanner will wait until the next eligible check."
      : recovery(state, reason, row.method === "alert") }),
    ...(search && { search_url: search.index }) };
}

export async function listJobChannels(db: PoolClient, adapters: string[]) {
  return (await db.query<SourceRow>(`select ${sourceFields} from app.discovery_sources s ${sourceActivity}
    where s.user_id=app.current_workspace() and s.adapter_id=any($1::text[]) and s.module='jobs' and not s.simulated
    order by s.platform,s.method`, [adapters])).rows;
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
