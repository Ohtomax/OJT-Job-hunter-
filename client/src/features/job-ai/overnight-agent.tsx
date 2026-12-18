import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { httpsLink } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { ChatgptControls } from "../../components/ui/chatgpt-controls.tsx";
import { PreparedLetters } from "./prepared-letters.tsx";

const names = { linkedin:"LinkedIn",jobstreet:"JobStreet PH",freelancer:"Freelancer.com" };
type Platform = keyof typeof names;
const platforms = Object.keys(names) as Platform[];
const states = {running:"Running",paused:"Paused",stopped:"Stopped",complete:"Complete"};
type Run = { id:string;state:keyof typeof states;generation:number;starts:string;ends:string;finished:string|null;next:string|null;
  platforms:Platform[];ai:string;sharing:boolean;prepare:boolean;planned:number;analyzed:number };
type Source = { id:string;platform:Platform;name:string;method:string;health:string;coverage:string;reason:string|null;next:string|null;available:boolean };
type Item = {id:string; title:string; company:string|null;platform:Platform;url:string;score:number|null;
  assessment:string|null;prepared:boolean;verified_at:string|null;summary?:string|null;gap?:string|null;
  location?:string|null;screening?:{question:string;answer:string}[] };
type Snapshot = {ready:boolean;connected:boolean;run:Run|null;history:Run[];sources:Source[];
  cycles:{id:string;state:string;missed:number;roles:string[];found:number;added:number;reason:string|null;started_at:string}[];
  report:{items:Item[];submissions:number;activity:{name:string;method:string;status:string;checks:number;
    accepted:number;duplicates:number;incomplete:number;rejected:number}[]}|null };
type Options = {cv:string|null; paused:boolean; evidence:string[]; rules:{id:string;version:number;name:string;min_match_score:number}[]};
const stamp = (value:string) => new Date(value).toLocaleString();
const words = (value:string) => value.replaceAll("_"," ");

function Evidence({ options, selected, set }: {options?:Options;selected:string[];set:(items:string[])=>void}) {
  return <fieldset><legend>Résumé evidence for ChatGPT</legend>
    <p className="field-guidance">Choose up to 30 excerpts. Freelancer analysis uses the selected skill labels and permitted public project excerpts.</p>
    <div className="activity-list">{options?.evidence.map(line=><label key={line} className="choice">
      <input type="checkbox" checked={selected.includes(line)} disabled={selected.length>=30 && !selected.includes(line)}
        onChange={event=>set(event.target.checked ? [...selected,line] : selected.filter(item=>item!==line))} />{line}
    </label>)}</div>
    {!options?.evidence.length && <p>Activate a résumé with usable evidence to share selected excerpts.</p>}
  </fieldset>;
}

export function OvernightAgent() {
  const api = useWorkspace();
  const [reportId,setReportId] = useState("");
  const [ruleId,setRuleId] = useState("");
  const [selected,setSelected] = useState<Platform[]>(platforms);
  const [hours,setHours] = useState(8);
  const [interval,setIntervalMinutes] = useState(60);
  const [minimum,setMinimum] = useState(70);
  const [sharing,setSharing] = useState(false);
  const [prepare,setPrepare] = useState(false);
  const [resumeConsent,setResumeConsent] = useState(false);
  const [evidence,setEvidence] = useState<string[]>([]);
  const [pending,setPending] = useState(false);
  const [error,setError] = useState<unknown>();
  const [filter,setFilter] = useState("all");
  const snapshot = useQuery({queryKey:["overnight",api.owner,reportId],retry:false,refetchInterval:10_000,
    queryFn:({signal})=>api.json<Snapshot>("/overnight"+(reportId ? "?run="+encodeURIComponent(reportId) : ""),{signal})});
  const options = useQuery({queryKey:["job-ai-options",api.owner],retry:false,
    queryFn:({signal})=>api.json<Options>("/job-ai/options",{signal})});
  const data = snapshot.data, run = data?.run;
  const rule = options.data?.rules.find(item=>item.id===ruleId) ?? options.data?.rules[0];
  const active = data?.history.find(item=>item.state==="running" || item.state==="paused");
  const sourceReady = data?.sources.some(source=>source.available && selected.includes(source.platform));
  const items = data?.report?.items.filter(item=>filter==="all" || (filter==="verified" ? !!item.verified_at
    : filter==="prepared" ? item.prepared : item.platform===filter)) ?? [];
  const preparedJobs = data?.report?.items.filter(item=>item.prepared && item.platform!=="freelancer").map(item=>item.id) ?? [];
  async function request(path:string, method:"POST"|"PATCH", body:object) {
    setError(undefined); setPending(true);
    try { await api.json(path,{method,body}); await snapshot.refetch(); }
    catch(cause) { setError(cause); }
    finally { setPending(false); }
  }
  async function start(event:FormEvent) {
    event.preventDefault();
    if (!rule || !options.data?.cv) return;
    await request("/overnight","POST",{ cv:options.data.cv,rule:rule.id,version:rule.version,platforms:selected,hours,interval,minimum,
      sharing,prepare:sharing && prepare,...(sharing && {evidence}) });
    setReportId("");
  }
  const command = (action:string) => active && void request(`/overnight/${active.id}`,"PATCH",{action,generation:active.generation});
  const reauthorize = () => active && void request(`/overnight/${active.id}/approval`,"POST",
    {generation:active.generation,sharing:true,evidence});

  return <main className="job-search">
    <div className="page-heading"><h1>Overnight Agent</h1><div className="actions">
      <Link className="button" to="/job-search">AI job search</Link><Link className="button" to="/automation">Automation Center</Link>
    </div></div>
    <Feedback error={error ?? snapshot.error ?? options.error} retry={()=>void snapshot.refetch()} />
    <div className="automation-lists">
      <Panel title={active ? "Current run" : "Schedule a run"} icon="rules">
        <ChatgptControls disabled={pending} onChange={()=>void snapshot.refetch()} />
        {active ? <>
          <p role="status">{states[active.state]} · AI {words(active.ai)} · Ends {stamp(active.ends)}</p>
          {active.next && <p>Next cycle {stamp(active.next)}</p>}
          {active.state==="paused" && <p>Check Automation Center and your pinned résumé and rule before resuming.</p>}
          <div className="actions">
            {active.state==="running" ? <><button onClick={()=>command("pause")} disabled={pending}>Pause run</button>
              <button onClick={()=>command("run_now")} disabled={pending}>Run search now</button></>
              : <button onClick={()=>command("resume")} disabled={pending}>Resume run</button>}
            <button onClick={()=>command("stop")} disabled={pending}>Stop run</button>
          </div>
          {active.state==="running" && active.sharing && active.ai!=="authorized" && <>
            <p>Local discovery can continue. To resume AI, select the same résumé excerpts and confirm sharing for the remaining time.</p>
            <Evidence options={options.data} selected={evidence} set={setEvidence} />
            <label className="choice"><input type="checkbox" checked={resumeConsent}
              onChange={event=>setResumeConsent(event.target.checked)} />I approve sharing these excerpts with OpenAI again for this run.</label>
            <button onClick={reauthorize} disabled={pending || !data?.connected || !resumeConsent || !evidence.length}>Resume AI analysis</button>
          </>}
        </> : <form onSubmit={start}>
          <label>Matching rule<select value={rule?.id ?? ""} onChange={event=>setRuleId(event.target.value)}>
            {!rule && <option value="">No enabled rules</option>}
            {options.data?.rules.map(item=><option key={item.id} value={item.id}>{item.name} · {item.min_match_score}%</option>)}
          </select></label>
          <label>Duration in hours<input type="number" min="1" max="24" required value={hours} onChange={event=>setHours(event.target.valueAsNumber)} /></label>
          <label>Check interval in minutes<input type="number" min="15" max="240" required value={interval} onChange={event=>setIntervalMinutes(event.target.valueAsNumber)} /></label>
          <label>Minimum job match<input type="number" min="70" max="100" required value={minimum} onChange={event=>setMinimum(event.target.valueAsNumber)} /></label>
          <p className="field-guidance">Uses the stricter of this minimum and your rule. Projects use Freelancer Hunter preferences.</p>
          <fieldset><legend>Platforms</legend>{platforms.map(item=><label key={item} className="choice">
            <input type="checkbox" checked={selected.includes(item)} onChange={event=>setSelected(event.target.checked
              ? [...selected,item] : selected.filter(value=>value!==item))} />{names[item]}
          </label>)}</fieldset>
          <label className="choice"><input type="checkbox" checked={sharing} disabled={!data?.connected}
            onChange={event=>setSharing(event.target.checked)} />Use ChatGPT and share only selected résumé evidence and permitted posting excerpts during this run.</label>
          {sharing && <>
            <Evidence options={options.data} selected={evidence} set={setEvidence} />
            <label className="choice"><input type="checkbox" checked={prepare} onChange={event=>setPrepare(event.target.checked)} />Prepare cover letters and freelance proposal suggestions for verified matches.</label>
          </>}
          {!sourceReady && data && <p>Enable a permitted method in <Link to="/sources">Sources</Link> to start the run.</p>}
          {!options.data?.cv && options.data && <p>Activate a résumé in <Link to="/profile">Profile &amp; CV</Link>.</p>}
          <button className="primary" disabled={pending || !data?.ready || !sourceReady || !rule || !options.data?.cv
            || options.data.paused || (sharing && (!data.connected || !evidence.length))}>Start Overnight Agent</button>
        </form>}
      </Panel>
      <Panel title="Platform health" icon="sources">
        <p>Each method keeps its own schedule and access checks. Alert delivery follows the platform’s schedule.</p>
        {data?.sources.length ? <ul className="activity-list">{data.sources.map(source=><li key={source.id}>
          <strong>{source.name}</strong><small>{source.method} · {source.health} · {source.coverage}</small>
          {source.reason && <small>{words(source.reason)}</small>}
          {source.next && <small>Next source check {stamp(source.next)}</small>}
        </li>)}</ul> : <p>No permitted source methods configured.</p>}
        <Link to="/sources">Manage sources</Link>
      </Panel>
      {run && data && <>
        <Panel title="Morning report" icon="tracker">
          <label>Run history<select value={reportId} onChange={event=>setReportId(event.target.value)}>
            <option value="">Latest run</option>{data.history.map(item=><option key={item.id} value={item.id}>{stamp(item.starts)} · {states[item.state]}</option>)}
          </select></label>
          <p>{states[run.state]} · {stamp(run.starts)} – {stamp(run.finished ?? run.ends)}</p>
          <p>{data.cycles.filter(cycle=>cycle.state!=="running").length} recorded cycles · {data.cycles.reduce((sum,cycle)=>sum+cycle.missed,0)} missed intervals</p>
          <p>{run.planned} AI planning attempts · {run.analyzed} AI assessment attempts · {data.report?.submissions ?? 0} submissions</p>
          <p>{data.report?.items.filter(item=>item.verified_at).length ?? 0} current verified opportunities · {data.report?.items.filter(item=>item.prepared).length ?? 0} current prepared drafts</p>
          {data.report?.activity.map(item=><p key={`${item.name}/${item.method}/${item.status}`}>{item.name} · {item.checks} {item.status} ·
            {" "}{item.accepted} accepted · {item.duplicates} duplicates · {item.incomplete} incomplete · {item.rejected} rejected</p>)}
          {!data.report?.activity.length && <p>No completed source checks or alert receipts recorded in this window.</p>}
          <details><summary>Cycle history</summary><ul className="activity-list">{data.cycles.map(cycle=><li key={cycle.id}>
            <strong>{stamp(cycle.started_at)} · {cycle.state}</strong>
            <small>{cycle.found} eligible items checked · {cycle.added} new to this run</small>
            {!!cycle.roles.length && <small>AI priorities · {cycle.roles.join(", ")}</small>}
            {cycle.reason && <small>{words(cycle.reason)}</small>}
          </li>)}</ul></details>
        </Panel>
        <Panel title="Run opportunities" icon="search">
          <label>Filter opportunities<select value={filter} onChange={event=>setFilter(event.target.value)}>
            <option value="all">All</option><option value="verified">Verified</option><option value="prepared">Prepared drafts</option>
            {platforms.map(item=><option key={item} value={item}>{names[item]}</option>)}
          </select></label>
          {!items.length && <p>No current opportunities in this view. Source activity and alerts are reported separately.</p>}
          <ul className="activity-list">{items.map(item=>{
            const link = httpsLink(item.url);
            return <li key={item.id}>{link ? <a target="_blank" rel="noopener noreferrer" href={link}>{item.title}</a> : <strong>{item.title}</strong>}
              <small>{names[item.platform]}{item.company && ` · ${item.company}`} · {item.verified_at ? "Verified" : "Availability unverified"}
                {item.score!==null && ` · ${item.score}% skill match`}{item.assessment && ` · ${words(item.assessment)}`}</small>
              {item.location && <small>{item.location}</small>}
              {item.summary && <small>{item.summary}</small>}
              {item.gap && <small>{item.gap}</small>}
              {item.screening?.map(({question,answer})=> <details key={question}><summary>{question}</summary>
                <p>Suggested answer from your résumé</p><blockquote>{answer}</blockquote></details>)}
              {item.platform==="freelancer" && <Link to={`/freelancer?lead=${item.id}`}>{item.prepared ? "Review proposal" : "View project evidence"}</Link>}
            </li>;
          })}</ul>
          <Link to="/dashboard?module=jobs">View job match evidence</Link>
        </Panel>
        {!!preparedJobs.length && <PreparedLetters running={active?.state==="running"} matchIds={preparedJobs} />}
      </>}
    </div>
  </main>;
}
