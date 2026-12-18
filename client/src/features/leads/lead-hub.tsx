import { useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";
import { timeLabel } from "../discovery/automation-page.tsx";
import { AnalysisPanel, LeadAutomation, type Analysis } from "./lead-analysis.tsx";
import { LeadPreferences } from "./lead-preferences.tsx";

type TrackingState = "new" | "saved" | "dismissed" | "do_not_contact" | "bid_submitted" | "contacted" | "replied" | "won" | "lost";
type Lead = {
  id: string; version: number; title?: string; state: TrackingState; decision?: string; availability?: string;
  first_matched_at?: string | null; action_at?: string | null; follow_up_at?: string | null;
  expires_at?: string | null; analysis?: Analysis | null; ai_fit?: Analysis["fit"] | null;
  budget?: { currency: string; basis: "fixed" | "hourly" | null; min: string; max: string } | null;
  link?: string | null; excerpt?: string | null; match_reasons?: string[]; review_flags?: string[];
  contact_instruction?: string | null;
  draft?: { text: string; origin: string; needs_review: boolean } | null;
};
type Module = "freelancer" | "facebook";
type View = "matches" | "drafts" | "tracker" | "preferences";
type LeadPage = { items: Lead[]; next_cursor: string | null };
const labels: Record<TrackingState, string> = {
  new: "New", saved: "Saved", dismissed: "Dismissed", do_not_contact: "Do not contact", bid_submitted: "Bid submitted",
  contacted: "Contacted", replied: "Replied", won: "Won", lost: "Lost",
};
const terminal = new Set<TrackingState>(["dismissed", "do_not_contact", "won", "lost"]);

function formatBudget(budget: Lead["budget"]) {
  if (!budget) return "Budget unavailable";
  const format = (amount: string) => String(amount).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
  const amount = budget.min === budget.max ? format(budget.min) : `${format(budget.min)}–${format(budget.max)}`;
  return `${budget.currency} ${amount}${budget.basis === "hourly" ? "/hour" : budget.basis === null ? " · Billing basis unreported" : " fixed"}`;
}

function LeadDetail({ id, module, close }: { id: string; module: Module; close: () => void }) {
  const api = useWorkspace();
  const client = useQueryClient();
  const key = ["lead", api.owner, id];
  const path = `/leads/${id}`;
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api.json<Lead>(path, { signal }) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const [edit, setEdit] = useState<string>();
  const lead = query.data;
  const buyerAction = module === "freelancer" ? "bid_submitted" : "contacted";
  const draftLabel = module === "freelancer" ? "Bid proposal"
    : lead?.contact_instruction === "public_reply" ? "Public comment draft" : "Response draft";

  async function change(patch: Record<string, unknown>, remove = false) {
    if (!lead) return;
    setBusy(true);
    setError(undefined);
    try {
      const updated = await api.json<Lead>(path, { method: remove ? "DELETE" : "PATCH",
        body: { expected_version: lead.version, ...patch } });
      if (remove) close();
      else {
        if ("draft_text" in patch) setEdit(undefined);
        client.setQueryData(key, updated);
        setNotice("Lead updated.");
      }
      await client.invalidateQueries({ queryKey: ["leads", api.owner, module] });
    } catch (cause) {
      setError(cause);
      await query.refetch();
    } finally {
      setBusy(false);
    }
  }
  function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("draft") ?? "").trim();
    void change({ draft_text: value || null });
  }
  function saveReminder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("reminder") ?? "");
    void change({ follow_up_at: value ? new Date(value).toISOString() : null });
  }

  return <Panel title={lead?.title ?? (lead?.state === "do_not_contact" ? "Suppressed lead" : "Lead details")}>
    <button type="button" onClick={close}>Close lead details</button>
    <Feedback error={query.error ?? error} />
    <p role="status">{notice}</p>
    {lead && <>
      <p>{labels[lead.state]}{lead.availability === "unknown" && " · Availability unverified"}</p>
      {lead.budget && <p>{formatBudget(lead.budget)}</p>}
      {lead.excerpt && <p>{lead.excerpt}</p>}
      {!!lead.match_reasons?.length && <ul aria-label="Match evidence">{lead.match_reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
      {!!lead.review_flags?.length && <p>Review needed · {lead.review_flags.map(value => value.replaceAll("_", " ")).join(", ")}</p>}
      {lead.contact_instruction === "public_reply" && <p>The requester asks for a public comment.</p>}
      {lead.contact_instruction === "blocked" && <p>Contact instructions need review before replying.</p>}
      {lead.link && <p><a href={lead.link} target="_blank" rel="noreferrer">{module === "freelancer" ? "Open original project" : "Open original post"}</a></p>}
      {lead.analysis && <AnalysisPanel analysis={lead.analysis}
        useDraft={!busy && lead.decision === "matched" && (lead.state === "new" || lead.state === "saved")
          && lead.contact_instruction !== "blocked" ? () => {
            setEdit(lead.analysis?.draft ?? "");
            setNotice("Suggestion added to the editor. Review it before saving.");
          } : undefined} />}
      {lead.decision === "matched" && !terminal.has(lead.state) && lead.contact_instruction !== "blocked"
        && <form onSubmit={saveDraft}>
        {lead.draft?.needs_review && <p>The request changed. Review your draft before using it.</p>}
        <label htmlFor="lead-draft">{draftLabel}</label>
        <textarea id="lead-draft" name="draft" rows={5} maxLength={4000} disabled={busy}
          value={edit ?? lead.draft?.text ?? ""} onChange={event => setEdit(event.target.value)} />
        <div className="actions">
          <button type="submit" disabled={busy}>Save draft</button>
          {lead.draft && <button type="button" onClick={async () => {
            try { await navigator.clipboard.writeText(lead.draft!.text); setNotice("Saved draft copied."); }
            catch (cause) { setError(cause); }
          }}>Copy saved draft</button>}
        </div>
      </form>}
      {lead.draft?.origin === "user" && lead.decision !== "matched" && lead.contact_instruction !== "blocked"
        && <details><summary>Earlier draft for review</summary><p>{lead.draft.text}</p></details>}
      {(lead.state === "new" || lead.state === "saved") && <div className="actions">
        {lead.state === "new" && <button disabled={busy} onClick={() => void change({ state: "saved" })}>Save lead</button>}
        <button disabled={busy} onClick={() => void change({ state: "dismissed" })}>Dismiss</button>
        <button disabled={busy} onClick={() => void change({ state: buyerAction })}>
          {module === "freelancer" ? "Record a bid I submitted" : "Record contact I made"}</button>
      </div>}
      {!terminal.has(lead.state) && <button disabled={busy} onClick={() => {
        if (window.confirm("Suppress this request and erase its details?")) void change({ state: "do_not_contact" });
      }}>Do not contact</button>}
      {lead.action_at && <p>Recorded {timeLabel(lead.action_at)}</p>}
      {(lead.state === buyerAction || lead.state === "replied") && <>
        <div className="actions">
          {lead.state !== "replied" && <button disabled={busy} onClick={() => void change({ state: "replied" })}>Record reply</button>}
          <button disabled={busy} onClick={() => void change({ state: "won" })}>Record won</button>
          <button disabled={busy} onClick={() => void change({ state: "lost" })}>Record lost</button>
        </div>
        {lead.follow_up_at && <p>Follow-up {timeLabel(lead.follow_up_at)}</p>}
        <form onSubmit={saveReminder}>
          <label>Follow-up date and time on this device<input name="reminder" type="datetime-local" required /></label>
          <div className="actions"><button type="submit" disabled={busy}>Set reminder</button>
            {lead.follow_up_at && <button type="button" disabled={busy} onClick={() => void change({ follow_up_at: null })}>Clear reminder</button>}</div>
        </form>
      </>}
      <button type="button" disabled={busy} onClick={() => {
        if (window.confirm("Delete this lead and its draft? A distinct future delivery could surface the opportunity again.")) void change({}, true);
      }}>Delete lead</button>
    </>}
  </Panel>;
}

export function LeadHub({ module }: { module: Module }) {
  const api = useWorkspace();
  const [params, setParams] = useSearchParams();
  const requested = params.get("view");
  const view: View = requested === "drafts" || requested === "tracker" || requested === "preferences" ? requested : "matches";
  const selected = params.get("lead");
  const project = module === "freelancer";
  const tabs: Record<View, string> = project
    ? { matches: "Recommended Projects", drafts: "Bid Proposals", tracker: "Bidding Tracker", preferences: "Preferences" }
    : { matches: "Potential Clients", drafts: "Message Drafts", tracker: "Client Tracker", preferences: "Preferences" };
  const [search, setSearch] = useState("");
  const query = useInfiniteQuery<LeadPage, Error, InfiniteData<LeadPage>, string[], string>({
    queryKey: ["leads", api.owner, module, view, search], enabled: view !== "preferences",
    initialPageParam: "", getNextPageParam: page => page.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) => {
      const filters = new URLSearchParams({ module, limit: "25" });
      if (view === "drafts" || (project && view === "matches")) filters.set("decision", "matched");
      if (search) filters.set("q", search);
      if (pageParam) filters.set("cursor", pageParam);
      return api.json<LeadPage>(`/leads?${filters}`, { signal });
    },
    refetchOnWindowFocus: "always", refetchInterval: 60_000,
  });
  const rows = query.data?.pages.flatMap(page => page.items).filter(lead => {
    if (view === "tracker") return lead.state !== "new";
    return (lead.state === "new" || lead.state === "saved") && lead.decision !== "excluded" && lead.availability !== "closed"
      && (!lead.expires_at || Date.parse(lead.expires_at) > Date.now());
  }) ?? [];

  return <main className="leads">
    <div className="page-heading">
      <h1>{project ? "Freelancer Hunter" : "Facebook Client Hunter"}</h1>
      <Link className="button" to={`/sources?module=${module}`}><Icon name="sources" />{project ? "Project sources" : "Group Sources"}</Link>
    </div>
    <nav aria-label="Lead views" className="lead-tabs">{Object.entries(tabs).map(([name, label]) =>
      <Link key={name} to={`?view=${name}`} aria-current={view === name ? "page" : undefined}>{label}</Link>)}</nav>
    <LeadAutomation key={module} module={module} />
    <div className="lead-layout">
      {view === "preferences" ? <LeadPreferences module={module} /> : <Panel title={tabs[view]} icon={module}>
        <form className="lead-filter" onSubmit={event => { event.preventDefault(); setSearch(String(new FormData(event.currentTarget).get("q") ?? "").trim()); }}>
          <label>Find in received leads<span className="input-icon"><Icon name="search" /><input name="q" type="search" maxLength={120} /></span></label>
          <button type="submit">Filter</button>
        </form>
        <Feedback error={query.error} retry={() => void query.refetch()} />
        {query.isLoading && <p>Loading leads…</p>}
        {query.isSuccess && !rows.length && <EmptyState>No leads in this view.</EmptyState>}
        {rows.length > 0 && <ul className="activity-list">{rows.map(lead => <li key={lead.id}>
          <Link to={`?view=${view}&lead=${lead.id}`} aria-current={lead.id === selected ? "true" : undefined}>{lead.title ?? "Suppressed lead"}</Link>
          {lead.ai_fit && <span className="health" data-fit={lead.ai_fit}>AI · {lead.ai_fit} fit</span>}
          <small>{lead.decision === "review" && lead.state === "new" ? "Review needed" : labels[lead.state]}
          {lead.title && <> · {formatBudget(lead.budget)}</>}
          {lead.follow_up_at && <> · Follow-up {timeLabel(lead.follow_up_at)}</>}</small>
        </li>)}</ul>}
        {query.hasNextPage && <button type="button" disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}>More leads</button>}
      </Panel>}
      {selected && <LeadDetail key={selected} id={selected} module={module} close={() => setParams({ view })} />}
    </div>
  </main>;
}
