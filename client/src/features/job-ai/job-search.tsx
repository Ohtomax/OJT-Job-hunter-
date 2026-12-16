import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { ChatgptControls } from "../../components/ui/chatgpt-controls.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";

type Rule = { id: string; name: string; version: number; mode: string; min_match_score: number; daily_email_cap: number };
type Options = { rules: Rule[]; cv: string | null; evidence: string[]; paused: boolean; live: boolean };
type Preview = { id: string; rule: Rule; criteria: { engagement: string; titles: string[]; requirements: string[];
  exclusions: string[]; locations: string[]; modes: string[] } };
const labels = { disabled: "Setup required", restore_hold: "Paused after restore", disconnected: "Connect to start",
  ready: "Ready", paused: "Paused", running: "Running", failed: "Stopped after an error", stopped: "Stopped",
  analysis_limit: "Analysis limit reached", complete: "Run complete" };
export type SearchStatus = { state: keyof typeof labels; failure?: string; active?: string; searched: number; analyzed: number;
  searchLimit: number; limit: number; next: string | null };
type Command = (method: "POST" | "PATCH" | "DELETE", body?: object) => Promise<void>;

function Setup({ options, start, disabled }: { options: Options; start: Command; disabled: boolean }) {
  const api = useWorkspace();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [hourly, setHourly] = useState(false);
  const [selected, setSelected] = useState("");
  const [brief, setBrief] = useState("");
  const [engagement, setEngagement] = useState("contract");
  const rule = options.rules.find(item => item.id === selected) ?? options.rules[0];
  async function interpret(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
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
    void start("POST", { preview: preview?.id, sharing: data.has("sharing"), sending: data.has("sending"),
      hourly, searches: hourly ? Number(data.get("searches")) : 1, analyses: Number(data.get("analyses")),
      evidence: data.getAll("evidence").map(Number) });
  }
  if (!options.cv || !options.evidence.length) return <p><Link to="/profile">Activate a résumé</Link> with usable skills or project evidence first.</p>;
  if (options.paused) return <p>Resume discovery in <Link to="/automation">Automation Center</Link> to start.</p>;
  if (!rule) return <p>Create and enable a matching rule below. For a focused search, try an 80% skill threshold.</p>;
  if (!preview) return <form onSubmit={event => void interpret(event)}>
    <label>Matching rule<select value={rule.id} disabled={busy} onChange={event => setSelected(event.target.value)}>
      {options.rules.map(item => <option key={item.id} value={item.id}>{item.name} · {item.min_match_score}%</option>)}
    </select></label>
    <label>Engagement<select value={engagement} disabled={busy} onChange={event => setEngagement(event.target.value)}>
      <option value="contract">Freelance or contract</option><option value="employment">Permanent employment</option>
      <option value="internship">Internship or OJT</option>
    </select></label>
    <label>Describe the work you want<textarea required minLength={6} maxLength={700} disabled={busy} rows={3}
      placeholder="Remote React web projects open to developers in the Philippines. Exclude senior roles."
      value={brief} onChange={event => setBrief(event.target.value)} /></label>
    <label className="choice"><input name="consent" type="checkbox" required />
      Share this public brief and engagement with ChatGPT to preview a search. Leave out personal information.</label>
    <button className="primary" disabled={busy || disabled}>{busy ? "Interpreting…" : "Preview search"}</button>
    <Feedback error={error} />
  </form>;
  const criteria = preview.criteria;
  return <form onSubmit={begin}>
    <h3>{preview.rule.name} · {criteria.engagement}</h3>
    <p>Search terms can broaden discovery. Your saved rule and {preview.rule.min_match_score}% minimum still apply.</p>
    <dl>{[["Role titles", criteria.titles], ["Required", criteria.requirements], ["Excluded", criteria.exclusions],
      ["Locations", criteria.locations], ["Work arrangements", criteria.modes]].map(([label, values]) =>
      <div key={String(label)}><dt>{label}</dt><dd>{Array.isArray(values) && values.length ? values.join(" · ") : "Any"}</dd></div>)}</dl>
    <fieldset><legend>Private résumé evidence</legend>
      <p>Choose 1–30 excerpts for analysis and drafting. They stay out of web searches.</p>
      {options.evidence.map((text, index) => <label className="choice" key={text}>
        <input type="checkbox" name="evidence" value={index} />{text}</label>)}
    </fieldset>
    <label className="choice"><input type="checkbox" checked={hourly} onChange={event => setHourly(event.target.checked)} />Repeat hourly</label>
    {hourly && <label>Maximum searches<input name="searches" type="number" defaultValue="3" min="1" max="24" required /></label>}
    <label>Maximum analyses<input name="analyses" type="number" defaultValue="10" min="1" max="50" required /></label>
    <label className="choice"><input type="checkbox" name="sharing" required />
      Allow these public search terms and separate analysis of verified postings with my selected evidence using my shared ChatGPT allowance.</label>
    {preview.rule.mode === "auto_send" && <>
      <p>New email matches for this rule revision will wait for AI checks or manual review, including after this run ends.</p>
      {options.live && <label className="choice"><input type="checkbox" name="sending" />
        Allow automatic email applications for verified matches in this run, up to {preview.rule.daily_email_cap} per day within my profile cap.</label>}
    </>}
    <p>Leave sending off for manual review. Portal applications always require your submission.</p>
    <div className="actions"><button disabled={disabled} className="primary">Start AI search</button>
      <button type="button" disabled={disabled} onClick={() => setPreview(undefined)}>Edit brief</button></div>
  </form>;
}

export function JobSearch() {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const status = useQuery({ queryKey: ["job-ai", api.owner], retry: false,
    queryFn: ({ signal }) => api.json<SearchStatus>("/job-ai", { signal }),
    refetchInterval: query => query.state.data?.state === "running" ? 5000 : 30_000 });
  const data = status.data;
  const running = data?.state === "running" || data?.state === "paused";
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
  return <Panel title="AI job search" icon="rules">
    <Feedback error={error ?? status.error ?? options.error} />
    <p role="status">{data ? labels[data.state] : "Checking…"} {data?.active && (data.active === "search" ? "· Searching the web" : "· Checking verified matches")}</p>
    {data?.state === "disabled" && <p>Start your local app with <code>CHATGPT_PLUS_LOCAL=1</code> to enable ChatGPT.</p>}
    {enabled && <div className="actions"><ChatgptControls disabled={pending} onChange={() => void status.refetch()} /></div>}
    {data && data.searchLimit > 0 && <p>{data.searched} of {data.searchLimit} search requests · {data.analyzed} of {data.limit} analysis requests
      {data.next && " · Next search " + new Date(data.next).toLocaleString()}</p>}
    {running && <>
      <div className="actions"><button disabled={pending} onClick={() => void change("PATCH", { paused: data.state === "running" })}>
        {data.state === "paused" ? "Resume search" : "Pause search"}</button>
        <button disabled={pending} onClick={() => void change("DELETE")}>Stop search</button></div>
      <p>Stopping search leaves queued emails unchanged. Review them in <Link to="/tracker">Tracker</Link>.</p>
    </>}
    {enabled && !running && data?.state !== "disconnected" && options.data &&
      <Setup key={options.data.cv + JSON.stringify(options.data.rules)} options={options.data} start={change} disabled={pending} />}
  </Panel>;
}
