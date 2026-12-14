import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { modules, type Module } from "../discovery/automation-page.tsx";

const moduleKeys = Object.keys(modules) as Module[];
type Counts = { observed: number; matched: number; actions: number; incomplete: number;
  active: number; replied: number; won: number; lost: number; due: number };
type SourceHealth = { id: string; module: Module; name: string; simulated: boolean; health: string; coverage: string;
  reason: string | null; last_success_at: string | null; last_delivery_at: string | null; empty_result: boolean };
type Card = { module: Module; entity_id: string; event_at: string; title: string; state: string;
  source_names: string[]; simulated: boolean };
type Dashboard = { as_of: string; date: string; time_zone: string; counts: Record<Module, { live: Counts; simulated: Counts }>;
  sources: SourceHealth[]; items: Card[]; next_cursor: string | null };

const actionLabel = { jobs: "Submitted", freelancer: "Bids recorded", facebook: "Contacts recorded" };
const matchedLabel = { jobs: "New applications", freelancer: "New project matches", facebook: "New client matches" };

function CountTable({ counts, selected }: { counts: Dashboard["counts"]; selected: Module[] }) {
  return <div className="tracker-table-scroll" role="region" aria-label="Daily totals" tabIndex={0}>
    <table className="tracker-table">
      <thead><tr><th scope="col">Module</th><th scope="col">Observed</th><th scope="col">New matches</th>
        <th scope="col">Recorded actions</th><th scope="col">Incomplete alerts</th><th scope="col">Current outcomes</th>
        <th scope="col">Follow-ups due</th></tr></thead>
      <tbody>{selected.flatMap(module => (["live", "simulated"] as const).filter(kind =>
        kind === "live" || Object.values(counts[module][kind]).some(Boolean)).map(kind => {
        const total = counts[module][kind];
        return <tr key={`${module}-${kind}`}>
          <th scope="row">{modules[module]}{kind === "simulated" && " (simulated)"}</th>
          <td>{total.observed}</td><td>{total.matched} <small>{matchedLabel[module].toLowerCase()}</small></td>
          <td>{total.actions} <small>{actionLabel[module].toLowerCase()}</small></td><td>{total.incomplete}</td>
          <td>{total.active} active · {total.replied} replied{module !== "jobs" && ` · ${total.won} won`} · {total.lost} closed</td>
          <td>{total.due}</td>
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
    refetchInterval: 45_000, refetchOnMount: "always", refetchOnWindowFocus: "always", refetchOnReconnect: "always",
  });
  const { refetch, data } = query;
  useEffect(() => {
    function connectivity() { setOffline(!navigator.onLine); }
    function focus() { if (document.visibilityState === "visible") void refetch({ cancelRefetch: false }); }
    window.addEventListener("online", connectivity);
    window.addEventListener("offline", connectivity);
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("online", connectivity);
      window.removeEventListener("offline", connectivity);
      window.removeEventListener("focus", focus);
    };
  }, [refetch]);

  const sourceOptions = data?.sources ?? [];
  const visibleSources = sourceOptions.filter(item => !source || item.id === source);
  const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: data?.time_zone });
  const format = (value: string) => formatter.format(new Date(value));
  return <main>
    <h1>Dashboard</h1>
    <p><Link to="/automation">Automation Center</Link> · <Link to="/sources">Manage sources</Link></p>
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
      <button type="button" disabled={query.isFetching || offline} onClick={() => void refetch()}>Refresh dashboard</button>
    </div>
    <Feedback error={query.error} />
    {query.error instanceof ApiError && query.error.code === "invalid_cursor" && <button type="button" onClick={() => setCursors([""])}>Start at first page</button>}
    {query.isLoading && <p role="status">Loading dashboard…</p>}
    {offline && !data && <p role="status">Offline. A dashboard snapshot will load when the connection returns.</p>}
    {data && <>
      <p role="status">{offline || query.isRefetchError ? "Showing saved data. " : ""}Last refreshed {format(data.as_of)} ({data.time_zone}).</p>
      <Panel title={`Activity for ${data.date}`}>
        <CountTable counts={data.counts} selected={module ? [module] : moduleKeys} />
      </Panel>
      <Panel title="New matches">
        {data.items.length ? <ul>{data.items.map(card => <li key={`${card.module}-${card.entity_id}`}>
          <Link to={cardLink(card)}>{card.title}</Link>{card.simulated && " (simulated)"}<br />
          {modules[card.module]} · {card.state.replaceAll("_", " ")} · {card.source_names.join(", ")} · {format(card.event_at)}
        </li>)}</ul> : <p>No new matches for this day and source selection.</p>}
        <div className="actions">
          <button type="button" disabled={cursors.length < 2 || query.isFetching} onClick={() => setCursors(value => value.slice(0, -1))}>Previous page</button>
          <button type="button" disabled={!data.next_cursor || query.isFetching} onClick={() => {
            const next = data.next_cursor;
            if (next) setCursors(value => [...value, next]);
          }}>Next page</button>
        </div>
      </Panel>
      <Panel title="Source health">
        {visibleSources.length ? <ul>{visibleSources.map(item => <li key={item.id}>
          <strong>{item.name}</strong>{item.simulated && " (simulated)"} · {item.health} · {item.coverage}
          {item.reason && ` · ${item.reason.replaceAll("_", " ")}`}
          {item.last_success_at && <> · {item.empty_result ? "0 results" : "Last success"} {format(item.last_success_at)}</>}
          {item.last_delivery_at && <> · Last delivery {format(item.last_delivery_at)}</>}
        </li>)}</ul> : <p>No sources are registered for this view.</p>}
      </Panel>
    </>}
  </main>;
}
