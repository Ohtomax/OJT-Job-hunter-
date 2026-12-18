import { useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { profileQuery } from "../../api/profile.ts";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";
import { modules, RunActivity, timeLabel, type Module, type Run } from "./automation-page.tsx";
import { JobChannelStatus, type JobChannel } from "./job-channel-status.tsx";

type Source = JobChannel & {
  scope: string; module: Module; search_url?: string; simulated: boolean; health: string; interval_minutes: number | null;
};
type Page<T> = { items: T[]; next_cursor: string | null };
type SourcePage = Page<Source> & { auto_send_rules: string[] };
type JobPreview = { id: string; title: string; employer: string; link: string; received_at: string };

function AddGroup({ refresh }: { refresh: () => Promise<unknown> }) {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    setPending(true);
    setError(undefined);
    setSaved(false);
    try {
      await api.json("/discovery/facebook-groups", { method: "POST",
        body: { url: String(fields.get("group")).trim(), authorized: fields.has("authorized") } });
      form.reset();
      setSaved(true);
      await refresh();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }
  return <div className="group-registration">
    <Panel icon="facebook" title="Add Facebook group">
      <p>Paste a group homepage once. Scans only see public posts with a direct link. Pages requiring sign-in are unavailable.</p>
      <form onSubmit={save}>
        <label>Group URL<input name="group" type="url" required maxLength={160}
          placeholder="https://www.facebook.com/groups/123456789/" /></label>
        <label className="choice"><input type="checkbox" name="authorized" required />
          I have permission from Meta and the group to collect public website requests.</label>
        <button className="primary" disabled={pending}>{pending ? "Saving…" : "Add group"}</button>
      </form>
      <Feedback error={error} />
      {saved && <p role="status">Group registered. Choose Enable source on its card to start scanning.</p>}
    </Panel>
  </div>;
}

function SourceCard({ source, autoSendRules, refresh }: {
  source: Source; autoSendRules: string[]; refresh: () => Promise<unknown>;
}) {
  const api = useWorkspace();
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  const [history, setHistory] = useState(false);
  const [showPreviews, setShowPreviews] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmEnable, setConfirmEnable] = useState(false);
  const runs = useQuery({
    queryKey: ["discovery-runs", api.owner, source.id],
    enabled: history,
    queryFn: ({ signal }) => api.json<Page<Run>>(`/discovery/sources/${source.id}/runs`, { signal }),
  });
  const projectPage = source.method === "browser" && source.module === "freelancer";
  const jobPage = source.method === "browser" && source.module === "jobs" && !source.simulated;
  const channel = source.operating_state && source.module === "jobs" && !source.simulated
    && (jobPage || source.method === "alert");
  const warn = source.module === "jobs" && autoSendRules.length > 0;
  const suspended = jobPage && source.enabled && source.health === "blocked";
  const previewLabel = jobPage ? "recent job listings" : "incomplete job alerts";
  const previews = useInfiniteQuery({
    queryKey: ["job-alert-previews", api.owner, source.id], enabled: showPreviews, initialPageParam: "",
    queryFn: ({ pageParam, signal }) => api.json<Page<JobPreview>>(
      `/discovery/sources/${source.id}/previews${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });

  async function patch(body: { enabled: boolean } | { interval_minutes: number }) {
    setPending(true);
    setError(undefined);
    try {
      await api.json(`/discovery/sources/${source.id}`, {
        method: "PATCH", body: { expected_version: source.version, ...body,
          ...((projectPage || jobPage) && "enabled" in body && body.enabled && confirmEnable && { authorized: true }) },
      });
      setConfirmEnable(false);
      setAcknowledged(false);
    } catch (cause) {
      setError(cause);
    } finally {
      await refresh();
      setPending(false);
    }
  }

  function updateInterval(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void patch({ interval_minutes: Number(new FormData(event.currentTarget).get("interval")) });
  }

  return <Panel title={source.name} icon={source.module === "jobs" ? "tracker" : source.module}>
    <p>{modules[source.module]} · {source.scope} · {source.method}
      {source.simulated && <span className="simulated">Simulated</span>}</p>
    {channel ? <JobChannelStatus source={source} heading={false} /> : <>
    <div className="source-line">
      <span className="health" data-state={source.health}>{source.health.replaceAll("_", " ")}</span>
      <span>{source.coverage} coverage{source.reason && <> · {source.reason.replaceAll("_", " ")}</>}</span>
    </div>
    <dl className="summary-list">
      <div><dt>Last check</dt><dd>{timeLabel(source.last_attempt_at)}</dd></div>
      <div><dt>Last success</dt><dd>{timeLabel(source.last_success_at)}</dd></div>
      {source.method === "alert" && <div><dt>Last delivery</dt><dd>{timeLabel(source.last_delivery_at)}</dd></div>}
      {source.next_check_at && <div><dt>Next check</dt><dd>{timeLabel(source.next_check_at)}</dd></div>}
    </dl></>}
    {channel && <p className="field-guidance">Discovery only. <Link to="/dashboard">Review discovered jobs</Link>.
      This channel never sends applications.</p>}
    {!channel && source.health === "blocked" && source.method === "browser" && !source.simulated &&
      <p role="status">Automatic checks stopped. After resolving the issue, pause and enable this source to retry.</p>}
    {jobPage && source.reason === "provider_throttled" && source.health === "deferred" &&
      <p role="status">The platform rate-limited this search. The worker will retry automatically.</p>}
    {jobPage && <>
      <p>Checks public listings without email alerts. In <Link to="/automation">Automation Center</Link>,
        choose <strong>Visible on this Mac</strong> to see the next permitted scan in Chrome.</p>
      {source.search_url && <div className="actions">
        <a className="button" target="_blank" rel="noopener noreferrer" href={source.search_url}>Open public search</a>
        <Link to="/job-search">AI assessment</Link>
      </div>}
      {suspended && <p className="field-guidance">Opening the search yourself does not restart the scanner or share your browser session.</p>}
      {!source.enabled && <label className="choice"><input type="checkbox" checked={confirmEnable}
        onChange={event => setConfirmEnable(event.target.checked)} />
        I have permission from this platform to scan its public job pages.</label>}
    </>}
    {projectPage && !source.enabled && <label className="choice"><input type="checkbox" checked={confirmEnable}
      onChange={event => setConfirmEnable(event.target.checked)} />
      I have written permission from Freelancer to scan this public category.</label>}
    {source.method === "browser" && source.module !== "jobs" && <p>
      Checks the first page without signing in. Matches and drafts stay local.{" "}
      <Link to={"/" + source.module}>{source.module === "facebook" ? "View potential clients" : "View recommended projects"}</Link>
    </p>}
    {warn && !source.enabled && <label className="choice"><input type="checkbox" checked={acknowledged}
      onChange={event => setAcknowledged(event.currentTarget.checked)} />
      I understand these Auto-Send rules may act on eligible matches{channel ? " from other sources" : ""}. {autoSendRules.join(", ")}</label>}
    {source.interval_minutes !== null && !suspended && <form className="interval-form" key={source.version} onSubmit={updateInterval}>
      <label>Minutes between scans<input type="number" name="interval" min={60} max={1440} step={1}
        defaultValue={source.interval_minutes} required /></label>
      <button type="submit" disabled={pending}>Save interval</button>
    </form>}
    <div className="actions">
      <button type="button" className={source.enabled ? undefined : "primary"} disabled={pending || (!source.enabled && ((warn && !acknowledged) || ((projectPage || jobPage) && !confirmEnable)))}
        onClick={() => void patch({ enabled: !source.enabled })}>{source.enabled ? "Pause source" : "Enable source"}</button>
      <button type="button" aria-expanded={history} onClick={() => setHistory(value => !value)}>
        {history ? "Hide run history" : "Show run history"}</button>
    </div>
    <Feedback error={error} />
    {history && <><Feedback error={runs.error} />{runs.data && <RunActivity runs={runs.data.items} />}</>}
    {source.module === "jobs" && (source.method === "alert" || jobPage) && <>
      {!jobPage && !source.simulated && <p className="field-guidance">Only matching notifications from your local mail rule appear here.
        {!source.last_delivery_at && " No delivery has been verified yet."} Alerts cannot authorize email applications.</p>}
      <button type="button" aria-expanded={showPreviews} onClick={() => setShowPreviews(value => !value)}>
        {showPreviews ? "Hide" : "Show"} {previewLabel}</button>
      {showPreviews && <section aria-label={jobPage ? "Recent job listings" : "Incomplete job alerts"}>
        {jobPage && <p>Listings seen in the past seven days, including roles below your match threshold.</p>}
        <Feedback error={previews.error} />
        {previews.isLoading && <p>Loading previews…</p>}
        {previews.isSuccess && !previews.data.pages.some(page => page.items.length) && <p>No {previewLabel}.</p>}
        <ul>{previews.data?.pages.flatMap(page => page.items).map(preview => <li key={preview.id}>
          <a href={preview.link} target="_blank" rel="noreferrer">{preview.title}</a> · {preview.employer}
          {" · "}{timeLabel(preview.received_at)}{!jobPage && " · Missing requirements"}
        </li>)}</ul>
        {previews.hasNextPage && <button type="button" disabled={previews.isFetchingNextPage}
          onClick={() => void previews.fetchNextPage()}>{jobPage ? "More job listings" : "More incomplete alerts"}</button>}
      </section>}
    </>}
  </Panel>;
}

export function SourcesPage() {
  const api = useWorkspace();
  const [parameters] = useSearchParams();
  const initial = parameters.get("module") ?? "";
  const [module, setModule] = useState(initial in modules ? initial : "");
  const profile = useQuery(profileQuery(api));
  const sources = useInfiniteQuery({
    queryKey: ["discovery-sources", api.owner, module], refetchInterval: 5_000, refetchOnWindowFocus: "always",
    initialPageParam: "",
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams();
      if (module) query.set("module", module);
      if (pageParam) query.set("cursor", pageParam);
      return api.json<SourcePage>(`/discovery/sources?${query}`, { signal });
    },
    getNextPageParam: data => data.next_cursor ?? undefined,
  });
  const rows = sources.data?.pages.flatMap(page => page.items) ?? [];
  const autoSendRules = sources.data?.pages[0]?.auto_send_rules ?? [];

  return <main>
    <div className="page-heading">
      <h1>Sources</h1>
      <Link className="button" to="/automation"><Icon name="automation" />Automation Center</Link>
    </div>
    {profile.data && !profile.data.active_cv_version_id && (!module || module === "jobs")
      && <p className="notice">Activate a ready CV to match job listings. <Link to="/profile">Open Profile and CV</Link></p>}
    <label className="module-filter">Module<select value={module} onChange={event => setModule(event.currentTarget.value)}>
      <option value="">All modules</option>
      {Object.entries(modules).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
    </select></label>
    {module === "jobs" && <details className="notice">
      <summary>Set up optional LinkedIn and JobStreet email alerts</summary>
      <p>Save a search on each platform and enable email alerts. For Gmail delivered to Apple Mail on this Mac,
        run <code>npm run job-alerts:prepare</code> in the project folder and configure the two mail rules as described
        in <code>docs/LOCAL_WORKSPACE.md</code>.</p>
      <p>Start with <code>OJT_JOB_ALERTS=1</code>, then enable the job alert cards without the Simulated label.
        Check Last delivery after your next alert. <Link to="/job-search">Open AI job search</Link></p>
    </details>}
    {module === "facebook" && <AddGroup refresh={() => sources.refetch()} />}
    {sources.isRefetchError && <p className="sync-warning" role="status">Showing saved source status. Refresh failed.</p>}
    <Feedback error={sources.error} />
    {sources.isLoading && <p>Loading sources…</p>}
    {sources.isSuccess && !rows.length && <p>No registered sources for this view.</p>}
    <div className="source-grid">
      {rows.map(source => <SourceCard key={source.id} source={source} autoSendRules={autoSendRules}
        refresh={() => sources.refetch()} />)}
    </div>
    {sources.hasNextPage && <button type="button" disabled={sources.isFetchingNextPage}
      onClick={() => void sources.fetchNextPage()}>More sources</button>}
  </main>;
}
