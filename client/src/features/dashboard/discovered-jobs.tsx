import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";

export type JobMetrics = {
  retained: number; first_seen: number; qualified: number; pending: number; recommended: number;
  duplicates: number; expired: number; incomplete: number; unread: number;
};
const platforms = { linkedin: "LinkedIn", jobstreet: "JobStreet PH" };
const methods = { browser: "Direct scan", alert: "Alert" };
const statuses = {
  qualified: "Qualified", incomplete: "Incomplete", provisional: "Provisional", below_threshold: "Below threshold",
  excluded: "Excluded", expired: "Expired",
};
const ai = { pending: "Awaiting AI", recommend: "Recommended", review: "Review", pass: "Pass", ineligible: "Not eligible" };
const employment = { part_time: "Part-time", full_time: "Full-time", mixed: "Mixed hours", unknown: "Unknown" };
const modes = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site", unknown: "Unknown" };
const sorts = { rank: "Best match", date: "Newest first", score: "Highest score", company: "Company A–Z", title: "Title A–Z", ai: "Awaiting AI first" };
const verification = { verified: "Verified", unverified: "Unverified", expired: "Expired" };
type Job = {
  id: string; title: string; company: string; platform: keyof typeof platforms; methods: (keyof typeof methods)[];
  listing_url: string | null; employment_type: keyof typeof employment | null; work_mode: keyof typeof modes | null;
  salary: string | null; location: string | null; score: number | null; ai_state: keyof typeof ai; status: keyof typeof statuses;
  verification: keyof typeof verification; posted_at: string | null; first_seen_at: string; last_seen_at: string;
  notice_at: string | null; read_at: string | null;
};
type JobDetail = Job & {
  sources: string[]; description: string | null; experience: string | null; expires_at: string | null; availability: string;
  last_verified_at: string | null; reason: string; possible_duplicate: boolean; rule_name: string | null; rule_version: string | null;
  evidence: null | {
    threshold: number; hard_checks: Record<string, boolean>; matched_skills: string[]; missing_skills: string[];
    concerns: string[]; experience_references: string[]; preferred_location: boolean; flexible: boolean;
  };
  assessment: null | { summary: string; gaps: string; concerns: string; matches: { requirement: string; evidence: string }[] };
  assessed_at: string | null;
};
type JobPage = { items: Job[]; next_cursor: string | null; as_of: string };
type Format = (value: string | null) => string;
const score = (job: Job) => job.score === null ? "Unscored" : `${job.score}%`;
const options = (values: Record<string, string>) =>
  Object.entries(values).map(([value, title]) => <option value={value} key={value}>{title}</option>);

function ListingLink({ job }: { job: Job }) {
  return job.listing_url ? <a href={job.listing_url} target="_blank" rel="noopener noreferrer"
    aria-label={`Original posting for ${job.title} at ${job.company}`}>Original posting</a> : <small>Link unavailable</small>;
}

function JobDrawer({ id, close, format }: { id: string; close: () => void; format: Format }) {
  const api = useWorkspace();
  const dialog = useRef<HTMLDialogElement>(null);
  const detail = useQuery({
    queryKey: ["discovered-jobs", api.owner, "detail", id],
    queryFn: ({ signal }) => api.json<JobDetail>(`/discovery/jobs/${id}`, { signal }),
    refetchOnWindowFocus: "always", refetchInterval: 45_000,
  });
  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => current?.close();
  }, []);
  const job = detail.data;
  const evidence = job?.evidence;
  const assessment = job?.assessment;
  return <dialog ref={dialog} className="application-drawer" aria-labelledby="discovery-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="drawer-header">
      <div><h2 id="discovery-title">{job?.title ?? "Job details"}</h2><p>{job?.company}</p></div>
      <button type="button" autoFocus onClick={close}>Close</button>
    </header>
    <div className="drawer-body">
      {detail.isLoading && <p role="status">Loading job details…</p>}
      <Feedback error={detail.error} retry={() => void detail.refetch()} />
      {detail.isRefetchError && <p className="sync-warning">Saved details may be outdated.</p>}
      {job && <>
        <div className="source-line"><span className="health">{verification[job.verification]}</span>
          {platforms[job.platform]} · <ListingLink job={job} /></div>
        {job.possible_duplicate && <p className="notice">Another board lists the same company and title. These may be different vacancies.</p>}
        <dl className="message-meta">
          <dt>Hours</dt><dd>{employment[job.employment_type ?? "unknown"]}</dd>
          <dt>Location</dt><dd>{modes[job.work_mode ?? "unknown"]} · {job.location ?? "Unknown"}</dd>
          <dt>Pay</dt><dd>{job.salary ?? "Unknown"}</dd>
          <dt>Experience</dt><dd>{job.experience ?? "Unknown"}</dd>
          <dt>Posted</dt><dd>{format(job.posted_at)}</dd>
          <dt>Deadline</dt><dd>{format(job.expires_at)}</dd>
          <dt>First seen</dt><dd>{format(job.first_seen_at)}</dd>
          <dt>Last seen</dt><dd>{format(job.last_seen_at)}</dd>
          <dt>Last verified</dt><dd>{format(job.last_verified_at)}</dd>
          <dt>Sources</dt><dd>{job.sources.join(" · ")}</dd>
        </dl>
        <section className="drawer-section">
          <h3>{score(job)} · {statuses[job.status]}</h3>
          <p>{job.reason.replaceAll("_", " ")}</p>
          {job.rule_name && <p>{job.rule_name} · revision {job.rule_version}</p>}
          {evidence && <>
            <p>Minimum skill coverage {evidence.threshold}%
              {evidence.flexible && " · Flexible hours"}{evidence.preferred_location && " · Preferred area"}</p>
            <dl className="message-meta">
              <dt>Matched skills</dt><dd>{evidence.matched_skills.join(", ") || "None recorded"}</dd>
              <dt>Missing skills</dt><dd>{evidence.missing_skills.join(", ") || "None recorded"}</dd>
              <dt>CV references</dt><dd>{evidence.experience_references.join(", ") || "None recorded"}</dd>
              <dt>Concerns</dt><dd>{evidence.concerns.join(", ").replaceAll("_", " ") || "None recorded"}</dd>
            </dl>
            <details><summary>Eligibility checks</summary>
              <ul>{Object.entries(evidence.hard_checks).map(([key, passed]) =>
                <li key={key}>{key.replaceAll("_", " ")} · {passed ? "Met" : "Unmet or unknown"}</li>)}</ul>
            </details>
          </>}
        </section>
        <section className="drawer-section"><h3>AI assessment · {ai[job.ai_state]}</h3>
          {assessment && <>
            <small>{format(job.assessed_at)}</small>
            <p>{assessment.summary}</p>
            <p><strong>Gaps</strong> {assessment.gaps}</p>
            <p><strong>Concerns</strong> {assessment.concerns}</p>
            <ul className="activity-list">{assessment.matches.map((item, index) => <li key={index}>
              {item.requirement}<small>{item.evidence}</small></li>)}</ul>
          </>}
        </section>
        {job.description && <section className="drawer-section"><h3>Posting text</h3>
          <p className="mail-text">{job.description}</p></section>}
      </>}
    </div>
  </dialog>;
}

function JobFilters({ apply }: { apply: (search: string) => void }) {
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new URLSearchParams();
    new FormData(event.currentTarget).forEach((value, name) => {
      if (String(value).trim()) query.set(name, String(value).trim());
    });
    apply(query.toString());
  }
  return <form onSubmit={search} onReset={() => apply("")}>
    <div className="lead-filter">
      <label>Find a job<input type="search" name="q" maxLength={120} placeholder="Title, company or job description" /></label>
      <label>Order by<select name="sort">{options(sorts)}</select></label>
      <button className="primary" type="submit">Search jobs</button>
      <button type="reset">Clear filters</button>
    </div>
    <details><summary>More filters</summary>
      <div className="filter-fields">
        <label>Board<select name="platform"><option value="">Both boards</option>{options(platforms)}</select></label>
        <label>Method<select name="method"><option value="">Any</option>{options(methods)}</select></label>
        <label>Verification<select name="verification"><option value="">Any</option>{options(verification)}</select></label>
        <label>Qualification<select name="status"><option value="">Any</option>{options(statuses)}</select></label>
        <label>Work mode<select name="work_mode"><option value="">Any</option>{options(modes)}</select></label>
        <label>Employment<select name="employment_type"><option value="">Any</option>{options(employment)}</select></label>
        <label>AI result<select name="ai_state"><option value="">Any</option>{options(ai)}</select></label>
        <label>Minimum score<input name="min_score" type="number" min={0} max={100} step={1} /></label>
        <label>First seen on<input name="date" type="date" /></label>
      </div>
    </details>
  </form>;
}

function JobsTable({ rows, format, open }: { rows: Job[]; format: Format; open: (id: string) => void }) {
  return <div className="tracker-table-scroll" role="region" aria-label="Job discoveries" tabIndex={0}>
    <table className="tracker-table jobs-table">
      <thead><tr>{["Role and company", "Board", "Work and pay", "Skill match", "AI result", "Posted"].map(title =>
        <th scope="col" key={title}>{title}</th>)}</tr></thead>
      <tbody>{rows.map(job => <tr key={job.id}>
        <th scope="row"><div className="cell-stack">
          <button className="company-link" type="button" onClick={() => open(job.id)}>{job.title}</button>
          <small>{job.company}</small></div></th>
        <td><div className="cell-stack">{platforms[job.platform]}
          <small>{job.methods.map(method => methods[method]).join(" + ")}</small>
          <ListingLink job={job} /></div></td>
        <td><div className="cell-stack">{employment[job.employment_type ?? "unknown"]} · {modes[job.work_mode ?? "unknown"]}
          <small>{job.salary ?? "Pay unknown"}</small></div></td>
        <td><div className="cell-stack"><strong>{score(job)}</strong><small>{statuses[job.status]}</small>
          <small>{verification[job.verification]}</small></div></td>
        <td><span className="health" data-state={job.ai_state === "recommend" ? "ready" : undefined}>{ai[job.ai_state]}</span></td>
        <td>{format(job.posted_at)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export function DiscoveredJobs({ metrics, source, date, format, offline }: {
  metrics: JobMetrics; source: string; date: string; format: Format; offline: boolean;
}) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [selected, setSelected] = useState<string>();
  const [mode, setMode] = useState<"all" | "unread" | "notices">("all");
  const [filters, setFilters] = useState("");
  const [pages, setPages] = useState([""]);
  const list = useQuery({
    queryKey: ["discovered-jobs", api.owner, source, mode, filters, pages.at(-1)],
    queryFn: ({ signal }) => {
      const query = new URLSearchParams(mode === "all" ? filters : "");
      if (mode === "unread") query.set("unread", "true");
      if (source) query.set("source_id", source);
      const cursor = pages.at(-1);
      if (cursor) query.set("cursor", cursor);
      return api.json<JobPage>(`/discovery/${mode === "all" ? "jobs" : "notices"}?${query}`, { signal });
    },
    refetchInterval: 45_000, refetchOnMount: "always", refetchOnWindowFocus: "always", refetchOnReconnect: "always",
  });
  const ack = useMutation({
    mutationFn: (id: string) => api.json(`/discovery/notices/${id}`, { method: "PATCH", body: { read: true } }),
    onSuccess: async () => {
      await Promise.all(["dashboard", "discovered-jobs"].map(key =>
        cache.invalidateQueries({ queryKey: [key, api.owner] })));
    },
  });
  function switchTo(view: typeof mode) {
    if (view === mode) return;
    setMode(view);
    setPages([""]);
    setFilters("");
  }
  const data = list.data;
  return <div className="job-summary discovered-jobs">
    <Panel title="Discovered jobs" icon="search">
      <p>LinkedIn and JobStreet PH · Discovery only. <Link to="/job-search">Manage AI analysis</Link></p>
      <dl className="summary-list job-metrics">
        {Object.entries({
          Retained: metrics.retained, [`New on ${date}`]: metrics.first_seen, Qualified: metrics.qualified,
          "Awaiting AI": metrics.pending, Recommended: metrics.recommended, Incomplete: metrics.incomplete,
          Expired: metrics.expired, "Duplicates prevented": metrics.duplicates,
        }).map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}
      </dl>
      <p className="field-guidance">The day filter applies to new jobs. Other totals and results cover all retained postings.
        Shared jobs count once, even when both a scan and an alert found them.</p>
      <div className="actions" role="group" aria-label="Discovery views">
        <button type="button" aria-pressed={mode === "all"} onClick={() => switchTo("all")}>All jobs</button>
        <button type="button" aria-pressed={mode === "unread"} onClick={() => switchTo("unread")}>Unread ({metrics.unread})</button>
        <button type="button" aria-pressed={mode === "notices"} onClick={() => switchTo("notices")}>All notices</button>
      </div>
      {mode === "all" && <JobFilters apply={value => { setFilters(value); setPages([""]); }} />}
      <Feedback error={list.error} retry={() => void list.refetch()} />
      <Feedback error={ack.error} />
      {list.isLoading && <p role="status">Loading discoveries…</p>}
      {(offline || list.isRefetchError) && <p role="status" className="sync-warning">Results may be outdated.</p>}
      {data && <>
        <small>Last checked {format(data.as_of)}</small>
        {!data.items.length ? <EmptyState icon="search">{mode === "all" ? "No jobs found for this view." : "No notices in this view."}</EmptyState>
          : mode === "all" ? <JobsTable rows={data.items} format={format} open={setSelected} />
          : <ul className="activity-list">{data.items.map(job => <li key={job.id}>
            <div className="source-line">
              <button className="company-link" type="button" onClick={() => setSelected(job.id)}>{job.title} · {job.company}</button>
              <span className="health">{job.read_at ? "Read" : "Unread"}</span>
              {!job.read_at && <button type="button" disabled={ack.isPending || offline} onClick={() => ack.mutate(job.id)}>Mark read</button>}
            </div>
            <small>{platforms[job.platform]} · {score(job)} · {ai[job.ai_state]} · {format(job.notice_at)}</small>
          </li>)}</ul>}
      </>}
      {(pages.length > 1 || data?.next_cursor) && <div className="tracker-pagination">
        <button type="button" disabled={pages.length < 2 || list.isFetching} onClick={() => setPages(values => values.slice(0, -1))}>Previous results</button>
        <button type="button" disabled={!data?.next_cursor || list.isFetching} onClick={() => {
          if (data?.next_cursor) setPages(values => [...values, data.next_cursor!]);
        }}>Next results</button>
      </div>}
    </Panel>
    {selected && <JobDrawer id={selected} close={() => setSelected(undefined)} format={format} />}
  </div>;
}
