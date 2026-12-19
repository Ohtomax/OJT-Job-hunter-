import { timeLabel, type Run } from "./automation-page.tsx";

const states = {
  disabled: "Disabled", paused: "Paused", waiting: "Waiting for first delivery", scheduled: "Scheduled",
  running: "Running", backoff: "Backoff", blocked: "Blocked", partial: "Partial", empty: "Checked, no results",
  stale: "Stale", receiving: "Receiving alerts",
};

export type JobChannel = {
  id: string; name: string; method: string; version: number; enabled: boolean; operating_state: keyof typeof states;
  coverage: string; reason: string | null; last_attempt_at: string | null; last_success_at: string | null;
  last_delivery_at: string | null; next_check_at: string | null; last_listing_at: string | null;
  discovered_count: number; qualified_count: number; rejected_count: number; incomplete_count: number;
  handoff_checked_at: string | null; recovery_action: string | null; diagnostics: Run["diagnostics"];
  last_accepted_count?: number | null;
};

export function JobChannelStatus({ source, heading = true, format = timeLabel }: {
  source: JobChannel; heading?: boolean; format?: (value: string) => string;
}) {
  const time = (value: string | null) => value ? format(value) : "Unknown";
  const state = source.operating_state;
  const alert = source.method === "alert";
  const info = source.diagnostics;
  const limited = source.reason === "provider_throttled" && (state === "partial" || state === "backoff");
  return <div className="job-channel">
    <div className="source-line">
      {heading && <strong>{source.name}</strong>}
      <span className="health" data-state={state}>{limited ? (state === "partial" ? "Partial · rate limited" : "Rate limited") : states[state]}</span>
    </div>
    <small>{alert ? "Email alerts" : "Direct scan"} · {source.enabled ? "Enabled" : "Disabled"} · {source.coverage} coverage</small>
    <small>Revision {source.version} · {source.discovered_count} discovered · {source.qualified_count} qualified here
      {" · "}{source.incomplete_count} incomplete · {source.rejected_count} rejected</small>
    <small>Last attempt {time(source.last_attempt_at)} · Last listing {time(source.last_listing_at)}</small>
    <small>Last success {time(source.last_success_at)}
      {alert ? <> · Last delivery {time(source.last_delivery_at)} · Checks on arrival</>
        : <> · Next check {source.next_check_at ? time(source.next_check_at) : "unscheduled"}</>}</small>
    {alert && <small>Last local intake check {time(source.handoff_checked_at)}. Mail delivery depends on your saved search and Mail rule.</small>}
    {limited && source.last_accepted_count != null && <small>{source.last_accepted_count} saved in the last scan.</small>}
    {source.reason && !limited && <small className="sync-warning">{source.reason.replaceAll("_", " ")}</small>}
    {info && <small>{info.stage}{info.http_status && ` · HTTP ${info.http_status}`} · {info.cards} cards · {info.details} details · {info.parser}</small>}
    {source.recovery_action && <small>{source.recovery_action}</small>}
  </div>;
}
