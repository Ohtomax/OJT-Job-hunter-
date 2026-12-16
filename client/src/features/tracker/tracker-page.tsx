import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { applicationDetailQuery, applicationListKey, readApplications, type Application } from "../../api/applications.ts";
import { ApiError } from "../../api/candidate.ts";
import { profileQuery } from "../../api/profile.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback } from "../../components/ui/feedback.tsx";
import { ApplicationDrawer } from "./application-drawer.tsx";
import { ExportControls } from "./export-controls.tsx";
import { StatusCell } from "./status-cell.tsx";
import { TrackerFilters } from "./tracker-filters.tsx";
import { dueLabel, methodLabel, workflowLabel } from "./tracker-labels.ts";

const columnLabel = { company: "Company", role: "Role", match_score: "Match score", applied_at: "Date applied",
  follow_up_due_at: "Follow-up", created_at: "Date added" };
type SortColumn = keyof typeof columnLabel;
type Order = { sort: SortColumn; direction: "asc" | "desc" };

const holds: Record<string, string> = { ai_review: "Waiting for AI checks or manual review",
  daily_cap: "Waiting for daily capacity", gmail_reauth: "Gmail reconnect required",
  delivery_unknown: "Delivery confirmation pending", sealed_payload_changed: "Earlier email attempt rejected" };

function DateValue({ value, formatter }: { value: string | null; formatter: Intl.DateTimeFormat }) {
  return value ? <time dateTime={value}>{formatter.format(new Date(value))}</time> : <span aria-label="No date">—</span>;
}

export function TrackerPage() {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [order, setOrder] = useState<Order>({ sort: "created_at", direction: "desc" });
  const [cursors, setCursors] = useState([""]);
  const [selected, setSelected] = useState<Application>();
  const [search, setSearch] = useSearchParams();
  const linkedId = search.get("application") ?? "";
  const validLink = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(linkedId);
  const linked = useQuery({ ...applicationDetailQuery(api, linkedId), enabled: validLink && !selected });
  const drawer = selected ?? (validLink ? linked.data?.application : undefined);
  const openedFrom = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (drawer || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (openedFrom.current?.isConnected) openedFrom.current.focus();
    else heading.current?.focus();
  }, [drawer]);
  const cursor = cursors.at(-1) ?? "";
  const requestFilters = { ...filters, ...order };
  const profile = useQuery(profileQuery(api));
  const timezone = profile.data?.time_zone ?? "UTC";
  const formatter = useMemo(() => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone }), [timezone]);
  const listKey = applicationListKey(api);
  const firstPageQuery = { queryKey: [...listKey, requestFilters, ""], queryFn: ({ signal }: { signal: AbortSignal }) =>
    readApplications(api, requestFilters, "", signal) };
  const page = useQuery({ ...firstPageQuery, queryKey: [...listKey, requestFilters, cursor],
    queryFn: ({ signal }) => readApplications(api, requestFilters, cursor, signal) });
  const rows = page.data?.items ?? [];
  const platforms = Array.from(new Set(["linkedin", "jobstreet", "lever", "greenhouse", ...rows.flatMap(row => row.platforms)])).sort();

  async function refresh() {
    await cache.invalidateQueries({ queryKey: listKey, refetchType: "none" });
    await cache.fetchQuery(firstPageQuery);
    setCursors([""]);
  }

  function sort(column: SortColumn) {
    setOrder(current => ({ sort: column, direction: current.sort === column ? current.direction === "asc" ? "desc" : "asc"
      : column === "company" || column === "role" ? "asc" : "desc" }));
    setCursors([""]);
  }

  function closeDrawer() {
    restoreFocus.current = true;
    setSelected(undefined);
    if (linkedId) {
      const next = new URLSearchParams(search);
      next.delete("application");
      setSearch(next, { replace: true });
    }
  }

  const header = (column: SortColumn) => <th scope="col" aria-sort={order.sort === column
    ? order.direction === "asc" ? "ascending" : "descending" : undefined}>
    <button type="button" className="column-sort" onClick={() => sort(column)}>{columnLabel[column]}
      {order.sort === column && <span aria-hidden="true">{order.direction === "asc" ? "↑" : "↓"}</span>}</button>
  </th>;

  return <main className="workspace-main tracker-main">
    <div className="page-heading">
      <h1 ref={heading} tabIndex={-1}>Application tracker</h1>
      <ExportControls filters={requestFilters} />
    </div>
    <TrackerFilters platforms={platforms} apply={values => { setFilters(values); setCursors([""]); }} />
    {page.isPending && <p role="status">Loading applications…</p>}
    <Feedback error={page.error} retry={() => void page.refetch()} />
    {cursor && page.error instanceof ApiError && page.error.code === "invalid_cursor" && <button type="button"
      onClick={() => setCursors([""])}>Start at first page</button>}
    {page.error && page.data && <p>Last loaded {formatter.format(new Date(page.dataUpdatedAt))} ({timezone}).</p>}
    {page.isSuccess && !rows.length && <EmptyState icon="tracker">{Object.keys(filters).length ? "No applications match these filters." : "No applications to show yet."}</EmptyState>}
    {!!rows.length && <div className="tracker-table-scroll" role="region" aria-label="Applications table" tabIndex={0}>
      <table className="tracker-table" aria-label="Applications">
        <thead><tr>
          {header("company")}{header("role")}<th scope="col">Platform</th>{header("match_score")}<th scope="col">Workflow</th>
          <th scope="col">Outcome</th>{header("applied_at")}{header("follow_up_due_at")}{header("created_at")}
        </tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}>
          <th scope="row"><button className="company-link" type="button" aria-label={`Open ${row.company} · ${row.role}`}
            onClick={event => { openedFrom.current = event.currentTarget; setSelected(row); }}>{row.company}</button></th>
          <td>{row.role}</td><td>{row.platforms.join(", ") || "—"}</td><td>{row.match_score}%</td>
          <td><div className="cell-stack">{workflowLabel[row.workflow_state]}
            {row.method && <small>{methodLabel[row.method]}</small>}{row.hold_reason && <small>{holds[row.hold_reason] ?? row.hold_reason.replaceAll("_", " ")}</small>}
          </div></td>
          <td><StatusCell row={row} refresh={refresh} /></td>
          <td><DateValue value={row.applied_at} formatter={formatter} /></td>
          <td><div className="cell-stack"><span className={`due-label due-${row.due}`}>{dueLabel[row.due]}</span>
            {row.follow_up_due_at && <DateValue value={row.follow_up_due_at} formatter={formatter} />}</div></td>
          <td><DateValue value={row.created_at} formatter={formatter} /></td>
        </tr>)}</tbody>
      </table>
    </div>}
    {page.data && (rows.length > 0 || !!cursor || page.data.next_cursor) && <div className="tracker-pagination">
      <span aria-live="polite">Page {cursors.length} · {rows.length} {rows.length === 1 ? "application" : "applications"} · {timezone}</span>
      <div className="actions">
        <button type="button" disabled={cursors.length < 2 || page.isFetching} onClick={() => setCursors(previous => previous.slice(0, -1))}>Previous page</button>
        <button type="button" disabled={!page.data.next_cursor || page.isFetching} onClick={() => {
          const next = page.data.next_cursor;
          if (next) setCursors(previous => [...previous, next]);
        }}>Next page</button>
      </div>
    </div>}
    {linkedId && !validLink && <p role="status">This application link is invalid.</p>}
    {validLink && !drawer && <Feedback error={linked.error} />}
    {drawer && <ApplicationDrawer key={drawer.id} row={drawer} format={formatter} close={closeDrawer} />}
  </main>;
}
