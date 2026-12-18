import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { httpsLink, type Workflow } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { ChatgptControls } from "../../components/ui/chatgpt-controls.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { SelectedJob } from "./selected-job.tsx";
import { DiscoveryAgent, useAgentStatus, useJobChannels } from "./discovery-agent.tsx";
import { JobChannelStatus } from "../discovery/job-channel-status.tsx";
import { workflowLabel } from "../tracker/tracker-labels.ts";
import { OvernightAgent } from "./overnight-agent.tsx";

type Rule = { id: string; name: string; version: number; mode: string; min_match_score: number; daily_email_cap: number };
type Options = { rules: Rule[]; cv: string | null; evidence: string[]; paused: boolean; live: boolean; licensed?: boolean };
type AlertTarget = { id: string; title: string; employer: string; platform: "linkedin" | "jobstreet" };
type Preview = { id: string; rule: Rule; targets?: AlertTarget[]; criteria: { engagement: string; titles: string[]; requirements: string[];
  exclusions: string[]; locations: string[]; modes: string[] } };
const labels = { disabled: "Setup required", restore_hold: "Paused after restore", disconnected: "Connect to start",
  ready: "Ready", paused: "Paused", running: "Running", failed: "Stopped after an error", stopped: "Stopped",
  analysis_limit: "Analysis limit reached", complete: "Run complete" };
const failures: Record<string, string> = {
  chatgpt_usage_limit: "Shared ChatGPT usage limit reached. Start a new search when usage is available.",
  chatgpt_disconnected: "The connection ended. Reconnect and review the search again.",
  search_changed: "Your rule, résumé, selected alert or connection changed. Review your search again.",
  evidence_changed: "A posting or application changed. Check the latest version in Tracker.",
  missing_citations: "The search returned no usable posting links. Coverage is unconfirmed.",
  search_unavailable: "Web search was unavailable for this connection. Configured board scans run separately.",
  local_database: "The local database check failed. Check workspace health and review Tracker before restarting.",
  unexpected_failure: "The run stopped for an unknown reason. Review Tracker before restarting.",
};
type Hit = { url: string; title: string; application?: string };
type Recent = { id: string; title: string; company: string; match_score: number; workflow: Workflow;
  hold_reason: string | null; applied_at: string | null; fit: "recommend" | "review" };
type SearchStatus = { state: keyof typeof labels; failure?: string; active?: string; searched: number; analyzed: number; selectedAlerts: number;
  failed_operation?: "search" | "analyze"; failure_message?: string;
  deliveries?: { submitted: number; uncertain: number; pending: number; held: number };
  searchLimit: number; limit: number; next: string | null; results: { hits: Hit[]; checked: string | null;
    automatic?: { until: string; cap: number; reasons: Record<string, number> };
    partial: boolean; drafted: number; skipped: number; queued: number } };
type Command = (method: "POST" | "PATCH" | "DELETE", body?: object) => Promise<void>;

function emailRequirements(options: Options, rule: Rule) {
  return [
    ...(!options.licensed ? ["A licensed job feed is required."] : []),
    ...(!options.live ? ["Live Gmail is disconnected or in test mode."] : []),
    ...(rule.mode !== "auto_send" || !(rule.daily_email_cap > 0)
      ? ["This rule requires Auto-Send and a positive email cap."] : []),
  ];
}

function EmailReadiness({ options, rule }: { options: Options; rule: Rule }) {
  const blockers = emailRequirements(options,rule);
  return <div className="notice">
    <strong>{blockers.length ? "Automatic email unavailable" : "Email setup available"}</strong>
    {!!blockers.length && <ul>{blockers.map(reason => <li key={reason}>{reason}</li>)}</ul>}
    <p>Only licensed jobs with verified employer email instructions qualify. Public scans and alerts cannot send.
      {" "}<Link to="/settings/connections">Gmail</Link> · <Link to="/rules">Rules</Link></p>
  </div>;
}

function Setup({ options, start, disabled }: { options: Options; start: Command; disabled: boolean }) {
  const api = useWorkspace();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [automatic, setAutomatic] = useState(false);
  const [hourly, setHourly] = useState(false);
  const [selected, setSelected] = useState("");
  const [brief, setBrief] = useState("");
  const [engagement, setEngagement] = useState("contract");
  const [evidenceCount, setEvidenceCount] = useState(0);
  const [targets, setTargets] = useState<string[]>([]);
  const rule = options.rules.find(item => item.id === selected) ?? options.rules[0];
  async function interpret(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setEvidenceCount(0);
    setTargets([]);
    setHourly(false);
    setAutomatic(false);
    setError(undefined);
    try {
      setPreview(await api.json<Preview>("/job-ai/preview", { method: "POST", body: {
        rule: rule.id, version: rule.version, cv: options.cv, brief: brief.trim().replace(/\s+/g, " "),
        engagement, consent: new FormData(event.currentTarget).has("consent"),
      } }));
    } catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  function begin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void start("POST", { preview: preview?.id, sharing: data.has("sharing"), sending: automatic || data.has("sending"),
      ...(automatic && { auto_apply: { channel: "email", daily_cap: Number(data.get("daily_cap")) } }),
      ...(targets.length > 0 && { targets }),
      hourly: automatic || hourly, searches: automatic || hourly ? Number(data.get("searches")) : 1, analyses: Number(data.get("analyses")),
      evidence: data.getAll("evidence").map(Number) });
  }
  if (!options.cv || !options.evidence.length) return <p><Link to="/profile">Activate a résumé</Link> with usable skills or project evidence first.</p>;
  if (options.paused) return <p>Resume discovery in <Link to="/automation">Automation Center</Link> to start.</p>;
  if (!rule) return <p><Link to="/rules">Create and enable a matching rule</Link>. For a focused search, try an 80% skill threshold.</p>;
  if (!preview) return <form onSubmit={event => void interpret(event)}>
    <label>Matching rule<select value={rule.id} disabled={busy} onChange={event => setSelected(event.target.value)}>
      {options.rules.map(item => <option key={item.id} value={item.id}>{item.name} · {item.min_match_score}%</option>)}
    </select></label>
    <label>Engagement<select value={engagement} disabled={busy} onChange={event => setEngagement(event.target.value)}>
      <option value="part_time">Part-time</option>
      <option value="contract">Freelance or contract</option><option value="employment">Permanent employment</option>
      <option value="internship">Internship or OJT</option>
    </select></label>
    {engagement === "part_time" && <EmailReadiness options={options} rule={rule} />}
    <label>Describe the work you want<textarea required minLength={6} maxLength={700} disabled={busy} rows={3}
      placeholder="Remote React web projects open to developers in the Philippines. Exclude senior roles."
      value={brief} onChange={event => setBrief(event.target.value)} /></label>
    <label className="choice"><input name="consent" type="checkbox" required />
      Share this public brief and engagement with ChatGPT to preview a search. Leave out personal information.</label>
    <button className="primary" disabled={busy || disabled}>{busy ? "Interpreting…" : "Preview search"}</button>
    <Feedback error={error} />
  </form>;
  const criteria = preview.criteria;
  const alerts = preview.targets ?? [];
  const cap = Math.min(5, preview.rule.daily_email_cap);
  const ready = emailRequirements(options,preview.rule).length === 0;
  return <form key={preview.id} onSubmit={begin}>
    <h3>{preview.rule.name} · {criteria.engagement.replace("_", "-")}</h3>
    <p>Search terms can broaden discovery. Your saved rule and {preview.rule.min_match_score}% minimum still apply.</p>
    <dl className="summary-list">{[["Role titles", criteria.titles], ["Required", criteria.requirements], ["Excluded", criteria.exclusions],
      ["Locations", criteria.locations], ["Work arrangements", criteria.modes]].map(([label, values]) =>
      <div key={String(label)}><dt>{label}</dt><dd>{Array.isArray(values) && values.length ? values.join(" · ") : "No restriction"}</dd></div>)}</dl>
    {criteria.engagement === "part_time" && <fieldset>
      <legend>Auto-apply by email</legend>
      <p>Only new Philippine web development jobs from licensed LinkedIn and JobStreet feeds qualify.
        Each employer must explicitly accept email applications. The minimum match is {Math.max(70, preview.rule.min_match_score)}%.</p>
      <p>Public board scans provide portal links only. LinkedIn and JobStreet form submission is unavailable.</p>
      {!ready && <EmailReadiness options={options} rule={preview.rule} />}
      <label className="choice"><input type="checkbox" disabled={!ready} checked={automatic}
        onChange={event => { setAutomatic(event.target.checked); setTargets([]); }} />
        Send my CV and tailored cover letter without asking me to review each application.</label>
      {automatic && <>
        <label>Daily application limit<input name="daily_cap" type="number" min="1" max={cap} defaultValue={cap} required /></label>
        <label>Hours to monitor new matches<input name="searches" type="number" min="1" max="24" defaultValue="3" required /></label>
        <p>Lower profile and rule limits apply. Unknown answers and declarations stop delivery.
          This run watches incoming matches without a separate AI web search.</p>
      </>}
    </fieldset>}
    {!automatic && alerts.length > 0 && <fieldset>
      <legend>Employer searches from job alerts</legend>
      <p>Include up to 10 recent alerts with matching titles. Only the employer and title join your public search.
        The original email and alert link stay local. {targets.length} selected.</p>
      <div className="actions">
        <button type="button" disabled={disabled} onClick={() => setTargets(alerts.slice(0, 10).map(item => item.id))}>
          Select latest {Math.min(10, alerts.length)}</button>
        {!!targets.length && <button type="button" onClick={() => setTargets([])}>Clear selection</button>}
      </div>
      <div className="job-evidence">{alerts.map(item => <label className="choice" key={item.id}>
        <input type="checkbox" checked={targets.includes(item.id)}
          disabled={disabled || (targets.length >= 10 && !targets.includes(item.id))}
          onChange={event => setTargets(event.target.checked ? [...targets, item.id] : targets.filter(id => id !== item.id))} />
        <span>{item.title} · {item.employer} <small>({item.platform === "linkedin" ? "LinkedIn" : "JobStreet"})</small></span>
      </label>)}</div>
    </fieldset>}
    <fieldset><legend>Private résumé evidence</legend>
      <p>Choose 1–30 excerpts for analysis and drafting. They stay out of web searches. {evidenceCount} selected.</p>
      <div className="job-evidence">{options.evidence.map((text, index) => <label className="choice" key={text}>
        <input type="checkbox" name="evidence" value={index} onChange={event => {
          const delta = event.target.checked ? 1 : -1;
          setEvidenceCount(count => count + delta);
        }} />{text}</label>)}</div>
    </fieldset>
    {!automatic && <label className="choice"><input type="checkbox" checked={hourly} onChange={event => setHourly(event.target.checked)} />Repeat hourly</label>}
    {!automatic && hourly && <label>Maximum searches<input name="searches" type="number" defaultValue="3" min="1" max="24" required /></label>}
    <label>Maximum analyses<input name="analyses" type="number" defaultValue="10" min="1" max="50" required /></label>
    <label className="choice"><input type="checkbox" name="sharing" required />
      {automatic ? "Allow ChatGPT to assess new verified matches and tailor letters using my selected CV evidence."
        : "Allow these public search terms and separate analysis of verified postings with my selected evidence using my shared ChatGPT allowance."}</label>
    {preview.rule.mode === "auto_send" && <>
      <p>New email matches for this rule revision will wait for AI checks or manual review, including after this run ends.</p>
      {criteria.engagement !== "part_time" && options.live && <label className="choice"><input type="checkbox" name="sending" />
        Allow automatic email applications for verified matches in this run, up to {preview.rule.daily_email_cap} per day within my profile cap.</label>}
    </>}
    <p>Leave sending off for manual review. Portal applications always require your submission.</p>
    <div className="actions"><button disabled={disabled || evidenceCount < 1 || evidenceCount > 30 || (automatic && !ready)} className="primary">{automatic ? "Start auto-apply" : "Start AI search"}</button>
      <button type="button" disabled={disabled} onClick={() => setPreview(undefined)}>Edit brief</button></div>
  </form>;
}

function useSearchStatus() {
  const api = useWorkspace();
  return useQuery({ queryKey: ["job-ai", api.owner], retry: false,
    queryFn: ({ signal }) => api.json<SearchStatus>("/job-ai", { signal }),
    refetchInterval: query => query.state.data?.state === "running" ? 5000 : 30_000 });
}

const skipLabels: Record<string, string> = {
  previously_seen: "Previously saved", outside_scope: "Outside this run", requires_answers: "Personal answers required",
  criteria: "Criteria unmet", evidence: "Insufficient evidence", unsupported_portal: "Manual portal only",
  ai_review: "AI review required", delivery_checks: "Email delivery unavailable",
};

function RunSummary({ data }: { data: SearchStatus }) {
  const { results, state } = data;
  return <>
    <div className="source-line" role="status">
      <span className="health" data-state={state === "failed" ? "error" : state}>{labels[state]}</span>
      {state === "running" && data.active && (data.active === "search" ? "Searching the web" : "Checking verified matches")}
    </div>
    {data.failure && <p role="alert" className="sync-warning">
      {data.failed_operation && <strong>{data.failed_operation === "search" ? "Web search stopped. " : "Job analysis stopped. "}</strong>}
      {data.failure_message ?? failures[data.failure] ?? failures.unexpected_failure}
    </p>}
    {results.automatic && <>
      <h3>Auto-apply by email</h3>
      <p>Daily limit {results.automatic.cap} · {data.analyzed} of {data.limit} analyses used
        {state === "running" && " · Ends " + new Date(results.automatic.until).toLocaleString()}</p>
      <dl className="summary-list job-metrics">
        <div><dt>Submitted</dt><dd>{data.deliveries?.submitted ?? 0}</dd></div>
        <div><dt>Pending</dt><dd>{data.deliveries?.pending ?? 0}</dd></div>
        <div><dt>Uncertain delivery</dt><dd>{data.deliveries?.uncertain ?? 0}</dd></div>
        <div><dt>Held for review</dt><dd>{data.deliveries?.held ?? 0}</dd></div>
        <div><dt>Skipped</dt><dd>{results.skipped}</dd></div>
      </dl>
      {results.skipped > 0 && <ul>{Object.entries(results.automatic.reasons).map(([key,count]) =>
        <li key={key}>{skipLabels[key] ?? "Other checks"} · {count}</li>)}</ul>}
      <p>Board forms require manual submission. <Link to="/tracker">Check application history</Link></p>
    </>}
    {data.searchLimit > 0 && <>
      <dl className="summary-list job-metrics">
        <div><dt>Search requests</dt><dd>{data.searched} / {data.searchLimit}</dd></div>
        {!!data.selectedAlerts && <div><dt>Selected alerts</dt><dd>{data.selectedAlerts}</dd></div>}
        <div><dt>Analyses</dt><dd>{data.analyzed} / {data.limit}</dd></div>
        <div><dt>Drafts saved</dt><dd>{results.drafted}</dd></div>
        <div><dt>Emails queued</dt><dd>{results.queued}</dd></div>
      </dl>
      <p className="field-guidance">{results.checked
        ? "Last successful search " + new Date(results.checked).toLocaleString() + (results.partial ? " · Partial coverage" : "")
        : "No successful web search yet."}
        {data.next && " · Next search " + new Date(data.next).toLocaleString()}</p>
    </>}
  </>;
}

export function JobSearchSummary() {
  const status = useSearchStatus();
  const agent = useAgentStatus();
  const api = useWorkspace();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<unknown>();
  async function stop() {
    setStopping(true);
    setError(undefined);
    try { await api.json("/job-ai", { method: "DELETE" }); }
    catch (cause) { setError(cause); }
    finally { await status.refetch(); setStopping(false); }
  }
  return <section className="panel job-summary">
    <div className="page-heading">
      <h2>AI job search</h2><Link to="/job-search">View search and results</Link>
    </div>
    {agent.data?.state === "running" ? <p role="status">Discovery agent running · {agent.data.searched} web searches
      {" · "}{agent.data.analyzed} assessments · {agent.data.leads.length} recent web leads</p>
      : status.error ? <p>Search status unavailable.</p> : status.data?.state && <RunSummary data={status.data} />}
    {agent.data?.failure && <p className="sync-warning">Discovery agent · {agent.data.failure.message}</p>}
    <Feedback error={error} />
    {status.data?.results?.automatic && status.data.state === "running" &&
      <button disabled={stopping} onClick={() => void stop()}>Stop auto-apply</button>}
    {status.data?.results?.checked && <p className="field-guidance">
      {status.data.results.hits.length} web leads in the latest run. Only verified applications enter the daily totals.</p>}
  </section>;
}

function Results({ data }: { data?: SearchStatus }) {
  const api = useWorkspace();
  const results = data?.results;
  const channels = useJobChannels();
  const recent = useQuery({ queryKey: ["job-ai-recent", api.owner, results?.drafted], retry: false,
    queryFn: ({ signal }) => api.json<{ items: Recent[] }>("/job-ai/recent", { signal }), refetchInterval: 30_000 });
  return <div className="job-results">
    <Panel title="Web leads" icon="search">
      <p>Search covers public Lever and Greenhouse listings. A link needs an independent match from your
        {" "}<Link to="/sources?module=jobs">configured job sources</Link> before it can become an application.</p>
      <h3>LinkedIn and JobStreet</h3>
      <p>Enable the part-time web developer scans in <Link to="/sources?module=jobs">Job sources</Link>.
        They check public listings independently of ChatGPT. Use Automatic discovery to analyze board matches.</p>
      {channels.data?.sources?.map(source => <JobChannelStatus source={source} key={source.id} />)}
      {channels.data?.configured && !channels.data.sources && <div className="source-line">
        {["linkedin", "jobstreet"].map(platform => {
          const active = channels.data.active.includes(platform + "_mail_ph");
          return <span className="health" key={platform} data-state={active ? "waiting" : "paused"}>
            {platform === "linkedin" ? "LinkedIn" : "JobStreet"} · {active ? "Enabled" : "Inactive"}</span>;
        })}
      </div>}
      <p className="field-guidance">{channels.error ? "Alert status unavailable. " : channels.data?.configured
        ? "Choose matching employers in your preview. Check delivery history in " : "Set up local mail rules under "}
        <Link to="/sources?module=jobs">Job sources</Link>. An alert alone cannot verify a vacancy.</p>
      {results?.checked && (results.hits.length ? <ul className="activity-list">{results.hits.map(hit => {
        const href = httpsLink(hit.url);
        if (!href || !["https://jobs.lever.co", "https://job-boards.greenhouse.io"].includes(new URL(href).origin)) return null;
        return <li key={href}>
          <a href={href} target="_blank" rel="noopener noreferrer">{hit.title}</a>
          <small>{new URL(href).hostname} · {hit.application
            ? <Link to={"/tracker?application=" + hit.application}>View verified match</Link> : "Awaiting verification"}</small>
        </li>;
      })}</ul> : <p>No matching web leads in this run.</p>)}
    </Panel>
    <Panel title="Recent assessments" icon="tracker">
      <p>Up to 20 current drafts from verified sources across runs. Open a role for evidence and gaps.</p>
      {!results?.automatic && !!results?.skipped && <p className="field-guidance">{results.skipped} skipped this run due to search criteria or insufficient evidence.</p>}
      <Feedback error={recent.error} />
      {recent.data && (recent.data.items.length ? <ul className="activity-list">{recent.data.items.map(item =>
        <li key={item.id}>
          <Link to={"/tracker?application=" + item.id}>{item.title} · {item.company}</Link>
          <small>{item.match_score}% skill match · {item.fit === "recommend" ? "Recommended" : "Review fit"} · {workflowLabel[item.workflow]}</small>
          {item.hold_reason && <small>{item.hold_reason.replaceAll("_", " ")}</small>}
          {item.applied_at && <small>Applied {new Date(item.applied_at).toLocaleString()}</small>}
          {item.workflow === "portal_ready" && <Link to="/portal">Complete portal submission</Link>}
          {item.workflow === "needs_review" && <Link to="/approval">Review application</Link>}
        </li>)}</ul> : <p className="field-guidance">No assessed drafts yet.</p>)}
    </Panel>
  </div>;
}

export function JobSearch() {
  const api = useWorkspace();
  const [params] = useSearchParams();
  return api.owner === "local" && params.get("mode") === "overnight" ? <OvernightAgent /> : <StandardJobSearch />;
}

function StandardJobSearch() {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const status = useSearchStatus();
  const agent = useAgentStatus();
  const [manual, setManual] = useState(false);
  const data = status.data;
  const running = data?.state === "running" || data?.state === "paused";
  const discovering = agent.data?.state === "running";
  const useDiscovery = agent.data && !running && (discovering || !manual);
  const enabled = !!data && !["disabled", "restore_hold"].includes(data.state);
  const options = useQuery({ queryKey: ["job-ai-options", api.owner], retry: false, gcTime: 0,
    enabled: enabled && !running && data?.state !== "disconnected",
    queryFn: ({ signal }) => api.json<Options>("/job-ai/options", { signal }) });
  const change: Command = async (method, body) => {
    setPending(true);
    setError(undefined);
    try { await api.json("/job-ai", { method, body }); }
    catch (cause) { setError(cause); }
    finally { await status.refetch(); setPending(false); }
  };
  return <main className="job-search">
    <div className="page-heading">
      <h1>AI job search</h1>
      <div className="actions">{api.owner === "local" && <Link className="button" to="/job-search?mode=overnight">Overnight Agent</Link>}
        <Link className="button" to="/rules">Matching rules</Link>
        <Link className="button" to="/sources?module=jobs">Job sources</Link></div>
    </div>
    {agent.data && <div className="actions" role="group" aria-label="Search mode">
      <button aria-pressed={!!useDiscovery} disabled={running} onClick={() => setManual(false)}>Automatic discovery</button>
      <button aria-pressed={!useDiscovery} disabled={discovering} onClick={() => setManual(true)}>Search and draft</button>
    </div>}
    {agent.error && <p className="sync-warning">Discovery agent status unavailable. Refresh to check the local workspace.</p>}
    {enabled && api.owner === "local" && <SelectedJob options={!running && !discovering && data?.state !== "disconnected" ? options.data : undefined} />}
    {useDiscovery && agent.data ? <>
      <Feedback error={options.error ?? status.error} />
      <DiscoveryAgent data={agent.data} options={options.data}
        refresh={() => { void agent.refetch(); void status.refetch(); }} />
    </> : <div className="automation-lists">
    <Panel title={running ? "Current search" : "Search setup"} icon="rules">
    <Feedback error={error ?? status.error ?? options.error} />
    {data && <RunSummary data={data} />}
    {data?.state === "disabled" && <p>Start your local app with <code>CHATGPT_PLUS_LOCAL=1</code> to enable ChatGPT.</p>}
    {enabled && <div className="actions"><ChatgptControls disabled={pending} onChange={() => void status.refetch()} /></div>}
    {running && data.results.automatic && <>
      <button disabled={pending} onClick={() => void change("DELETE")}>Stop auto-apply</button>
      <p>Stopping prevents new submissions. An email already handed off may still arrive.</p>
    </>}
    {running && !data.results.automatic && <>
      <div className="actions"><button disabled={pending} onClick={() => void change("PATCH", { paused: data.state === "running" })}>
        {data.state === "paused" ? "Resume search" : "Pause search"}</button>
        <button disabled={pending} onClick={() => void change("DELETE")}>Stop search</button></div>
      <p>Stopping search leaves queued emails unchanged. Review them in <Link to="/tracker">Tracker</Link>.</p>
    </>}
    {enabled && !running && data?.state !== "disconnected" && options.data &&
      <Setup key={options.data.cv + JSON.stringify(options.data.rules)} options={options.data} start={change} disabled={pending} />}
    </Panel>
    <Results data={data} />
    </div>}
  </main>;
}
