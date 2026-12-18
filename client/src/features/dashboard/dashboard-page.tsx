import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";
import { modules, type Module } from "../discovery/automation-page.tsx";
import { JobSearchSummary } from "../job-ai/job-search.tsx";
import { DiscoveredJobs, type JobMetrics } from "./discovered-jobs.tsx";
import { JobChannelStatus, type JobChannel } from "../discovery/job-channel-status.tsx";

const moduleKeys = Object.keys(modules) as Module[];
type Counts = { observed: number; matched: number; actions: number; incomplete: number;
  active: number; replied: number; won: number; lost: number; due: number };
type SourceHealth = JobChannel & { module: Module; simulated: boolean; health: string; empty_result: boolean };
type Card = { module: Module; entity_id: string; event_at: string; title: string; state: string;
  source_names: string[]; simulated: boolean };
type Dashboard = { as_of: string; date: string; time_zone: string; counts: Record<Module, { live: Counts; simulated: Counts }>;
  discovery?: JobMetrics; sources: SourceHealth[]; items: Card[]; next_cursor: string | null };

const actionLabel = { jobs: "Submitted", freelancer: "Bids recorded", facebook: "Contacts recorded" };
const matchedLabel = { jobs: "New applications", freelancer: "New project matches", facebook: "New client matches" };
const moduleIcons = { jobs: "tracker", freelancer: "freelancer", facebook: "facebook" } as const;

function CountTable({ counts, selected }: { counts: Dashboard["counts"]; selected: Module[] }) {
  return <div className="tracker-table-scroll" role="region" aria-label="Daily totals" tabIndex={0}>
    <table className="tracker-table activity-table">
      <thead><tr><th scope="col">Module</th><th scope="col">Observed</th><th scope="col">New matches</th>
        <th scope="col">Recorded actions</th><th scope="col">Incomplete alerts</th><th scope="col">Current outcomes</th>
        <th scope="col">Follow-ups due</th></tr></thead>
      <tbody>{selected.flatMap(module => (["live", "simulated"] as const).filter(kind =>
        kind === "live" || Object.values(counts[module][kind]).some(Boolean)).map(kind => {
        const total = counts[module][kind];
        return <tr key={`${module}-${kind}`}>
          <th scope="row"><span className="module-name"><span className={`panel-icon module-${module}`}><Icon name={moduleIcons[module]} /></span>
            <span>{modules[module]}{kind === "simulated" && <small className="simulated">Simulated</small>}</span>
          </span></th>
          <td><span className="metric-label" aria-hidden="true">Observed</span><strong>{total.observed}</strong></td>
          <td><strong>{total.matched}</strong><small>{matchedLabel[module].toLowerCase()}</small></td>
          <td><strong>{total.actions}</strong><small>{actionLabel[module].toLowerCase()}</small></td>
          <td><span className="metric-label" aria-hidden="true">Incomplete alerts</span><strong>{total.incomplete}</strong></td>
          <td className="outcomes">{total.active} active · {total.replied} replied<br />{module !== "jobs" && `${total.won} won · `}{total.lost} closed</td>
          <td><span className="metric-label" aria-hidden="true">Follow-ups due</span><strong>{total.due}</strong></td>
        </tr>;
      }))}</tbody>
    </table>
  </div>;
}

function cardLink(card: Card) {
  return card.module === "jobs" ? `/tracker?application=${card.entity_id}` : `/${card.module}?view=matches&lead=${card.entity_id}`;
}

export function DashboardPage() {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [module, setModule] = useState<Module | "">("");
  const [source, setSource] = useState("");
  const [date, setDate] = useState("");
  const [cursors, setCursors] = useState([""]);
  const [offline, setOffline] = useState(!navigator.onLine);
  const cursor = cursors.at(-1) ?? "";
  const query = useQuery({
    queryKey: ["dashboard", api.owner, module, source, date, cursor],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (module) params.set("module", module);
      if (source) params.set("source_id", source);
      if (date) params.set("date", date);
      if (cursor) params.set("cursor", cursor);
      return api.json<Dashboard>(`/dashboard?${params}`, { signal });
    },
    refetchInterval: query => query.state.data?.sources.some(item => item.operating_state === "running") ? 5_000 : 45_000,
    refetchOnMount: "always", refetchOnWindowFocus: "always", refetchOnReconnect: "always",
  });
  const { refetch, data } = query;
  useEffect(() => {
    function connectivity() { setOffline(!navigator.onLine); }
    function focus() {
      if (document.visibilityState !== "visible") return;
      void refetch({ cancelRefetch: false });
      void cache.refetchQueries({ queryKey: ["discovered-jobs", api.owner], type: "active" }, { cancelRefetch: false });
    }
    window.addEventListener("online", connectivity);
    window.addEventListener("offline", connectivity);
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("online", connectivity);
      window.removeEventListener("offline", connectivity);
      window.removeEventListener("focus", focus);
    };
  }, [refetch, cache, api.owner]);

  const sourceOptions = data?.sources ?? [];
  const visibleSources = sourceOptions.filter(item => !source || item.id === source);
  const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: data?.time_zone });
  const format = (value: string) => formatter.format(new Date(value));
  return <main className="dashboard">
    <div className="page-heading">
      <h1>Dashboard</h1>
      <div className="actions">
        <Link className="button" to="/automation"><Icon name="automation" />Automation Center</Link>
        <Link className="button" to="/sources"><Icon name="sources" />Manage sources</Link>
      </div>
    </div>
    <div className="tracker-filters dashboard-filters" role="group" aria-label="Dashboard filters">
      <label>Day <input type="date" value={date || data?.date || ""} onChange={event => {
        setDate(event.target.value); setCursors([""]);
      }} /></label>
      <button type="button" disabled={!date} onClick={() => { setDate(""); setCursors([""]); }}>Today</button>
      <label>Module <select value={module} onChange={event => {
        setModule(event.target.value as Module | ""); setSource(""); setCursors([""]);
      }}><option value="">All modules</option>{moduleKeys.map(key => <option key={key} value={key}>{modules[key]}</option>)}</select></label>
      <label>Source <select value={source} onChange={event => { setSource(event.target.value); setCursors([""]); }}>
        <option value="">All sources</option>{source && !sourceOptions.some(item => item.id === source) && <option value={source}>Selected source</option>}
        {sourceOptions.map(item => <option key={item.id} value={item.id}>{item.name}{item.simulated ? " (simulated)" : ""}</option>)}
      </select></label>
      <button type="button" className="primary" disabled={query.isFetching || offline} onClick={() => {
        void refetch();
        void cache.refetchQueries({ queryKey: ["discovered-jobs", api.owner], type: "active" });
      }}><Icon name="refresh" />Refresh dashboard</button>
    </div>
    <Feedback error={query.error} />
    {query.error instanceof ApiError && query.error.code === "invalid_cursor" && <button type="button" onClick={() => setCursors([""])}>Start at first page</button>}
    {query.isLoading && <p role="status">Loading dashboard…</p>}
    {offline && !data && <p role="status">Offline. A dashboard snapshot will load when the connection returns.</p>}
    {data && <>
      <p className={offline || query.isRefetchError ? "sync-warning" : "snapshot-time"} role="status">
        {offline || query.isRefetchError ? "Showing saved data. " : ""}Last refreshed {format(data.as_of)} ({data.time_zone}).
      </p>
      {data.discovery && <DiscoveredJobs key={source} metrics={data.discovery} source={source} date={data.date}
        format={value => value ? format(value) : "Unknown"} offline={offline} />}
      <Panel title={`Activity for ${data.date}`}>
        <CountTable counts={data.counts} selected={module ? [module] : moduleKeys} />
      </Panel>
      {(!module || module === "jobs") && !source && !date && <JobSearchSummary />}
      <div className="dashboard-lists">
        <Panel title="New matches" icon="inbox">
          {data.items.length ? <ul className="activity-list">{data.items.map(card => <li key={`${card.module}-${card.entity_id}`}>
            <Link to={cardLink(card)}>{card.title}</Link>{card.simulated && <span className="simulated">Simulated</span>}
            <small>{modules[card.module]} · {card.state.replaceAll("_", " ")} · {card.source_names.join(", ")} · {format(card.event_at)}</small>
          </li>)}</ul> : <EmptyState icon="search">No new matches for this day and source selection.</EmptyState>}
          {(cursors.length > 1 || data.next_cursor) &&
            <div className="actions">
              <button type="button" disabled={cursors.length < 2 || query.isFetching} onClick={() => setCursors(value => value.slice(0, -1))}>Previous page</button>
              <button type="button" disabled={!data.next_cursor || query.isFetching} onClick={() => {
                const next = data.next_cursor;
                if (next) setCursors(value => [...value, next]);
              }}>Next page</button>
            </div>}
        </Panel>
        <Panel title="Source health" icon="sources">
          {visibleSources.length ? <ul className="activity-list">{visibleSources.map(item => <li key={item.id}>
            {item.module === "jobs" && item.operating_state && !item.simulated
              ? <JobChannelStatus source={item} format={format} /> : <>
            <div className="source-line"><strong>{item.name}</strong>{item.simulated && <span className="simulated">Simulated</span>}
              <span className="health" data-state={item.health}>{item.health.replaceAll("_", " ")}</span>
            </div>
            <small>{item.coverage} coverage{item.reason && ` · ${item.reason.replaceAll("_", " ")}`}
              {item.last_success_at && <> · {item.empty_result ? "0 results" : "Last success"} {format(item.last_success_at)}</>}
              {item.last_delivery_at && <> · Last delivery {format(item.last_delivery_at)}</>}</small></>}
          </li>)}</ul> : <EmptyState>No sources are registered for this view.</EmptyState>}
        </Panel>
      </div>
    </>}
  </main>;
}
