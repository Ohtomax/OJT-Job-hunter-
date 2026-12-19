import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";

export const modules = { jobs: "Job Hunter", freelancer: "Freelancer Hunter", facebook: "Facebook Client Hunter" } as const;
export type Module = keyof typeof modules;
type BrowserMode = "background" | "visible";

export type Run = {
  id: string; source_name: string; module: Module; method: string; simulated: boolean;
  status: string; actual_browser_mode: BrowserMode | null; started_at: string;
  next_check_at: string | null; next_retry_at?: string | null; accepted_count: number; duplicate_count: number;
  incomplete_count: number; rejected_count: number; reason: string | null;
  diagnostics?: { stage: string; http_status: number | null; cards: number; details: number; parser: string } | null;
};

type Automation = {
  version: number; browser_mode: BrowserMode; discovery_paused: boolean;
  status: "restore_hold" | "pausing" | "paused" | "running" | "ready"; as_of: string;
  active_worker_count: number; last_completed_at: string | null; visible_browser_available: boolean;
  assisted_browser_active: boolean;
  active_runs: Run[]; activity: Run[];
};

const labels: Record<Automation["status"], string> = {
  restore_hold: "Paused after restore", pausing: "Pausing", paused: "Paused", running: "Running", ready: "Ready",
};

export const timeLabel = (input: string | null) => input
  ? new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(input))
  : "—";

export function RunActivity({ runs }: { runs: Run[] }) {
  return runs.length ? <ul className="activity-list">{runs.map(run => <li key={run.id}>
    <strong>{run.source_name}</strong>{run.simulated ? " (simulated)" : ""} · {run.status} · {timeLabel(run.started_at)}
    <small>{run.accepted_count} accepted, {run.duplicate_count} repeated, {run.incomplete_count} incomplete, {run.rejected_count} rejected
    {run.reason && <> · {run.reason === "provider_throttled" ? "rate limited" : run.reason.replaceAll("_", " ")}</>}</small>
    {run.reason === "provider_throttled" && run.next_retry_at && <small>Next eligible check {timeLabel(run.next_retry_at)}</small>}
    {run.diagnostics && <small>{run.diagnostics.stage}{run.diagnostics.http_status && ` · HTTP ${run.diagnostics.http_status}`}
      {" · "}{run.diagnostics.cards} cards · {run.diagnostics.details} details · {run.diagnostics.parser}</small>}
  </li>)}</ul> : <EmptyState>No discovery activity yet.</EmptyState>;
}

export function AutomationPage() {
  const api = useWorkspace();
  const query = useQuery({
    queryKey: ["automation", api.owner],
    queryFn: ({ signal }) => api.json<Automation>("/automation", { signal }),
    refetchInterval: 5_000,
    refetchOnWindowFocus: "always",
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const status = query.data;
  const busy = pending || query.isRefetchError;

  async function act(path: string, method: "PATCH" | "POST", body?: unknown, confirmation?: string) {
    setPending(true);
    setError(undefined);
    setNotice("");
    try {
      await api.json(path, { method, body });
      setNotice(confirmation ?? "Automation settings saved.");
    } catch (cause) {
      setError(cause);
    } finally {
      await query.refetch();
      setPending(false);
    }
  }

  const selectMode = (mode: BrowserMode) => status && act("/automation", "PATCH", {
    expected_version: status.version, browser_mode: mode,
  });
  const runCommand = (run: Run, action: "show" | "stop") => act(`/automation/runs/${run.id}/${action}`, "POST", undefined,
    action === "show" ? "Browser focus requested." : "Stop requested. The run remains visible until cleanup is confirmed.");

  return <main>
    <div className="page-heading">
      <h1>Automation Center</h1>
      <div className="actions"><Link className="button" to="/job-search?mode=overnight">Overnight Agent</Link>
        <Link className="button" to="/sources"><Icon name="sources" />Manage discovery sources</Link></div>
    </div>
    <Feedback error={query.error} />
    <Feedback error={error} />
    <p role="status">{notice}</p>
    {query.isLoading && <p>Loading discovery status…</p>}
    {status && <>
      {query.isRefetchError && <p>Showing status from {timeLabel(status.as_of)}. <button onClick={() => void query.refetch()}>Refresh</button></p>}
      <Panel title="Discovery" icon="automation">
        <div className="discovery-controls">
          <div>
            {status.assisted_browser_active && <p role="status">A visible assisted review is active in the <Link to="/portal">Portal queue</Link>.</p>}
            <p role="status" className="health" data-state={status.status}>{labels[status.status]} · {status.active_worker_count} active workers</p>
            <p>Last completed scan {timeLabel(status.last_completed_at)}</p>
            <p>Pause applies to new discovery work across all sources. Use the application queues to control pending emails.</p>
            <button type="button" disabled={busy || status.status === "restore_hold"} onClick={() => void act("/automation", "PATCH", {
              expected_version: status.version, discovery_paused: !status.discovery_paused,
            })}>{status.discovery_paused ? "Resume discovery" : "Pause discovery"}</button>
          </div>
          <fieldset disabled={busy}>
            <legend>Browser mode for future scans</legend>
            <label className="choice"><input type="radio" name="browser-mode" checked={status.browser_mode === "background"}
              onChange={() => void selectMode("background")} />Background</label>
            <label className="choice"><input type="radio" name="browser-mode" checked={status.browser_mode === "visible"}
              onChange={() => void selectMode("visible")} />Visible on this Mac</label>
            <p className="field-guidance">Public pages may be visible to people near the screen. Active scans keep their current mode.</p>
          </fieldset>
        </div>
      </Panel>
      <div className="automation-lists">
        <Panel title="Active scans" icon="search">
          {!status.active_runs.length && <EmptyState icon="monitor">No scans in progress.</EmptyState>}
          {Object.entries(modules).map(([key, name]) => {
            const runs = status.active_runs.filter(run => run.module === key);
            return runs.length > 0 && <section key={key}><h3>{name}</h3>
              {runs.map(run => <div key={run.id}>
                <p><strong>{run.source_name}</strong> · {run.method} · {run.status} · Started {timeLabel(run.started_at)}
                  {run.next_check_at && <> · Next check {timeLabel(run.next_check_at)}</>}</p>
                <div className="actions">
                  {run.actual_browser_mode === "visible" && run.status === "running" &&
                    <button type="button" disabled={busy || status.status === "restore_hold"}
                      onClick={() => void runCommand(run, "show")}>Show Browser</button>}
                  {run.actual_browser_mode === "background" && status.browser_mode !== "visible" &&
                    <button type="button" disabled={busy} onClick={() => void selectMode("visible")}>Use Visible for future scans</button>}
                  <button type="button" disabled={busy || run.status === "stopping"}
                    aria-label={`Stop run for ${run.source_name}`}
                    onClick={() => void runCommand(run, "stop")}>Stop run</button>
                </div>
              </div>)}
            </section>;
          })}
        </Panel>
        <Panel title="Recent activity" icon="calendar"><RunActivity runs={status.activity} /></Panel>
      </div>
    </>}
  </main>;
}
