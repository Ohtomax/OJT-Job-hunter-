import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { httpsLink } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { ChatgptControls } from "../../components/ui/chatgpt-controls.tsx";
import { JobChannelStatus, type JobChannel } from "../discovery/job-channel-status.tsx";
import { PreparedLetters } from "./prepared-letters.tsx";

type Options = { cv: string | null; paused: boolean; evidence: string[];
  rules: { id: string; name: string; version: number; min_match_score: number }[] };
const searchWarnings = {
  missing_citations: "No usable employer links returned",
  search_unavailable: "Employer web search unavailable",
  empty_search_text: "ChatGPT returned no search text. No leads were saved for this round",
};
type Status = {
  state: string; active?: string; until: string | null; next: string | null; web?: boolean; prepare_letters?: boolean;
  planned: number; searched: number; analyzed: number; skipped: number; hours: number; limit: number;
  failure?: { operation: string; message: string };
  history: { at: string; titles: string[]; found: number; added: number; employers: number; partial: boolean;
    issue?: keyof typeof searchWarnings }[];
  leads: { url: string; title: string; last_seen_at: string }[];
};
type Channels = { configured: boolean; active: string[]; sources?: JobChannel[];
  rules?: { id: string; name: string; sender: string }[] };
const states: Record<string,string> = { ready: "Ready to start", disabled: "Setup required",
  disconnected: "Connect to start", paused: "Stopped by pause", failed: "Stopped after an error",
  running: "Running", complete: "Session complete", stopped: "Stopped", restore_hold: "Paused after restore" };
const stamp = (date: string) => new Date(date).toLocaleString();

export function useAgentStatus() {
  const api = useWorkspace();
  return useQuery({ queryKey: ["discovery-agent", api.owner], enabled: api.owner === "local", retry: false,
    queryFn: ({ signal }) => api.json<Status>("/discovery/job-analysis",{ signal }),
    refetchInterval: query => query.state.data?.state === "running" ? 5000 : 30_000 });
}
export function useJobChannels() {
  const api = useWorkspace();
  return useQuery({ queryKey: ["job-alert-channels", api.owner], retry: false, refetchInterval: 30_000,
    queryFn: ({ signal }) => api.json<Channels>("/discovery/job-alerts", { signal }) });
}

function AgentForm({ options, canTarget, pending, start }: { options: Options; canTarget: boolean; pending: boolean;
  start: (body: object) => void }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [web, setWeb] = useState(true);
  const [ruleId, setRuleId] = useState("");
  const rule = options.rules.find(r => r.id === ruleId) ?? options.rules[0];
  if (options.paused) return <p>Resume discovery in <Link to="/automation">Automation Center</Link> first.</p>;
  if (!options.cv || !options.evidence.length) return <p><Link to="/profile">Activate a CV</Link> with usable evidence.</p>;
  if (!rule) return <p><Link to="/rules">Enable a matching rule</Link> to start.</p>;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    start({ cv: options.cv, rule: rule.id, version: rule.version, evidence: selected, sharing: data.has("sharing"),
      hours: Number(data.get("hours")), analyses: Number(data.get("analyses")), web,
      include_targets: web && canTarget && data.has("targets"), ...(data.has("letters") && { prepare_letters: true }) });
  };
  return <form onSubmit={submit}>
    <label>Discovery rule<select value={rule.id} onChange={event => setRuleId(event.target.value)}>
      {options.rules.map(item => <option value={item.id} key={item.id}>{item.name} · {Math.max(70,item.min_match_score)}%</option>)}
    </select></label>
    <p className="field-guidance">Part-time web development · Remote in the Philippines · No internships or unpaid work</p>
    <label className="choice"><input type="checkbox" checked={web} onChange={event => setWeb(event.target.checked)} />
      Let ChatGPT choose roles and search Lever and Greenhouse hourly</label>
    {web && canTarget && <label className="choice"><input type="checkbox" name="targets" />
      Include public employer names and job titles from recent matching LinkedIn and JobStreet alerts in web searches</label>}
    <div className="agent-limits">
      <label>Session hours<input name="hours" type="number" required min="1" max="24" defaultValue="8" /></label>
      <label>Max assessments<input name="analyses" type="number" required min="1" max="50" defaultValue="10" /></label>
    </div>
    <fieldset><legend>CV evidence · {selected.length} of 30 selected</legend>
      <div className="actions">
        <button type="button" onClick={() => setSelected(options.evidence.filter(s => s.startsWith("My CV lists ")).slice(0,30))}
          disabled={!options.evidence.some(s => s.startsWith("My CV lists "))}>Select listed skills</button>
        <button type="button" disabled={!selected.length} onClick={() => setSelected([])}>Clear</button>
      </div>
      <div className="job-evidence">{options.evidence.map(text =>
        <label key={text} className="choice"><input type="checkbox" checked={selected.includes(text)}
          disabled={selected.length >= 30 && !selected.includes(text)}
          onChange={event => setSelected(event.target.checked ? [...selected,text] : selected.filter(item => item !== text))} />{text}</label>)}</div>
    </fieldset>
    <label className="choice"><input name="letters" type="checkbox" />
      Prepare cover letters locally for verified jobs ChatGPT recommends. Use only my selected evidence.</label>
    <label className="choice"><input name="sharing" required type="checkbox" />
      Share these excerpts and qualifying job details with ChatGPT for this session. My CV stays out of public queries.</label>
    <button type="submit" className="primary" disabled={pending || !selected.length}>Start discovery agent</button>
    <p className="field-guidance">No applications or messages. {web && "Each hour uses up to one planning request and one web search. "}
      Restarting the app ends AI sharing.</p>
  </form>;
}

export function DiscoveryAgent({ options, data, refresh }: { options?: Options; data: Status; refresh: () => void }) {
  const api = useWorkspace();
  const [pending,setPending] = useState(false);
  const [error,setError] = useState<unknown>();
  const channels = useJobChannels();
  const running = data.state === "running";
  const change = async (body?: object) => {
    setPending(true);
    setError(undefined);
    try { await api.json("/discovery/job-analysis",{ method: body ? "POST" : "DELETE", body }); }
    catch (cause) { setError(cause); }
    finally { refresh(); setPending(false); }
  };
  return <div className="automation-lists">
    <div className="job-results">
      <Panel title="Discovery agent" icon="search">
        <div className="source-line" role="status">
          <span className="health" data-state={data.state === "failed" ? "error" : data.state}>{states[data.state]}</span>
          {running && (data.active || "Watching for qualified jobs")}
        </div>
        <p>Find part-time web development roles and assess qualified board matches against your CV.</p>
        <Feedback error={error} />
        {data.failure && <p className="sync-warning" role="alert">Stopped during {data.failure.operation}. {data.failure.message}</p>}
        {data.state === "disabled" ? <p>Start the local workspace with <code>CHATGPT_PLUS_LOCAL=1</code>.</p>
          : data.state !== "restore_hold" && <div className="actions">
            <ChatgptControls disabled={pending} onChange={refresh} />
            {running && <button disabled={pending} onClick={() => void change()}>Stop agent</button>}
          </div>}
        {data.hours > 0 && <>
          <dl className="summary-list job-metrics">
            <div><dt>Plans</dt><dd>{data.planned}</dd></div>
            <div><dt>Web searches</dt><dd>{data.searched}</dd></div>
            <div><dt>Assessments</dt><dd>{data.analyzed} / {data.limit}</dd></div>
          </dl>
          {data.skipped > 0 && <p>{data.skipped} skipped due to insufficient safe evidence.</p>}
          {data.next && <p>Next search · {stamp(data.next)}</p>}
          {data.until && <p>Session ends · {stamp(data.until)}</p>}
        </>}
        {running ? <p>{data.prepare_letters && "Preparing letters for verified recommendations. "}
          <Link to="/dashboard?module=jobs">View ranked matches and notices</Link></p>
          : options && !["disabled","restore_hold","disconnected"].includes(data.state) &&
          <AgentForm key={options.cv + JSON.stringify(options.rules) + JSON.stringify(options.evidence)} options={options}
            canTarget={!!channels.data?.active.length} pending={pending} start={body => void change(body)} />}
      </Panel>
      {data.state !== "restore_hold" && <PreparedLetters running={running} />}
      {!!data.history.length && <Panel title="Search history" icon="tracker">
        <ul className="activity-list">{[...data.history].reverse().map(row => <li key={row.at}>
          <strong>{row.titles.join(" · ")}</strong>
          {row.issue ? <small className="sync-warning">{stamp(row.at)} · {searchWarnings[row.issue]}. Board assessments can continue.</small>
            : <small>{stamp(row.at)} · {row.found} cited · {row.added} new · {row.employers} alert targets{row.partial && " · Partial coverage"}</small>}
        </li>)}</ul></Panel>}
    </div>
    <div className="job-results">
      <Panel title="LinkedIn and JobStreet" icon="rules">
        <p>Direct scans run separately from AI. <Link to="/sources?module=jobs">Manage sources</Link></p>
        {channels.error && <p role="alert">Source status unavailable. Displayed information may be stale.</p>}
        {channels.data && !channels.error && <details>
          <summary>Gmail alerts via Apple Mail · {channels.data.configured
            ? channels.data.active.length + " enabled" : "Intake off"}</summary>
          {!channels.data.configured && <p>Enable <code>OJT_JOB_ALERTS=1</code> on startup outside restore mode.</p>}
          <p>Enable saved search emails on each board. Keep Apple Mail and this workspace running.
            In Mail → Settings → Rules, select your Gmail account, match the exact sender and run the corresponding AppleScript.</p>
          <ul className="activity-list">{channels.data.rules?.map(rule => <li key={rule.id}>
            <strong>{rule.name} · {channels.data.active.includes(rule.id) ? "Intake enabled" : "Intake inactive"}</strong>
            <small>Rule name <code>{rule.id}</code> · Use <code>{rule.id}.scpt</code></small>
            <small>From <code>{rule.sender}</code></small>
          </li>)}</ul>
          <p>Check Last delivery below to confirm an alert arrived. This app cannot verify your Mail rules or read past messages.</p>
        </details>}
        {channels.data?.sources?.map(source => <JobChannelStatus source={source} key={source.id} />)}
        {channels.data && !channels.data.sources?.length && <p>No source activity confirmed yet.</p>}
      </Panel>
      <Panel title="Web leads" icon="search">
        <p>Recent employer links from AI searches. Each opening still needs independent verification.</p>
        {data.leads.length ? <ul className="activity-list">{data.leads.map(item => {
          const href = httpsLink(item.url);
          if (!href || !["https://jobs.lever.co","https://job-boards.greenhouse.io"].includes(new URL(href).origin)) return null;
          return <li key={item.url}><a target="_blank" rel="noopener noreferrer" href={href}>{item.title}</a>
            <small>{new URL(href).hostname} · {stamp(item.last_seen_at)}</small></li>;
        })}</ul> : <p className="field-guidance">No cited jobs in the last 30 days.</p>}
      </Panel>
    </div>
  </div>;
}
