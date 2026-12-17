import { useEffect, useRef, useState, type FormEvent } from "react";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

type Job = {
  board: "linkedin" | "jobstreet"; url: string; company: string; title: string;
  location: string | null; description: string;
};
type Options = { cv: string | null; evidence: string[]; paused: boolean };
type Assessment = { letter: string; findings: { fit: "recommend" | "review"; summary: string; gaps: string } };

function fromExtension(value: unknown): Job | undefined {
  if (typeof value !== "string" || value.length > 26000) return;
  let job: Job;
  try { job = JSON.parse(value); } catch { return; }
  if (!job || typeof job.url !== "string" || typeof job.description !== "string"
      || job.description.length < 30 || job.description.length > 12000
      || ![job.company, job.title, job.location ?? "unknown"].every(item => typeof item === "string" && item.trim() && item.length <= 255)) return;
  const prefix = job.board === "linkedin" ? "https://www.linkedin.com/jobs/view/"
    : job.board === "jobstreet" ? "https://ph.jobstreet.com/job/" : undefined;
  if (!prefix || !job.url.startsWith(prefix) || !/^[1-9]\d{0,18}$/.test(job.url.slice(prefix.length))) return;
  return { board: job.board, url: job.url, title: job.title, company: job.company, location: job.location, description: job.description };
}

export function SelectedJob({ options }: { options?: Options }) {
  const root = useRef<HTMLDetailsElement>(null);
  const [selected, setSelected] = useState<{ job: Job; until: number }>();
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const panel = root.current;
    if (!panel || selected) return;
    let pending = false;
    function receive(event: Event) {
      if (pending || !(event instanceof CustomEvent) || !panel) return;
      const job = fromExtension(event.detail);
      if (!job) return;
      pending = true;
      event.preventDefault();
      setExpired(false);
      setSelected({ job, until: Date.now() + 600_000 });
      panel.open = true;
      panel.scrollIntoView({ block: "start" });
    }
    panel.addEventListener("job-hunter-posting", receive);
    return () => panel.removeEventListener("job-hunter-posting", receive);
  }, [selected]);
  useEffect(() => {
    if (!selected) return;
    const timer = window.setTimeout(() => { setSelected(undefined); setExpired(true); }, selected.until - Date.now());
    return () => window.clearTimeout(timer);
  }, [selected]);

  return <details className="notice selected-job" id="selected-job-assistant" ref={root}>
    <summary>Chrome assistant · {selected ? selected.job.title : "Use a selected posting"}</summary>
    {selected ? <>
      <h3>{selected.job.title} · {selected.job.company}</h3>
      <p>{selected.job.location} · <a href={selected.job.url} rel="noopener noreferrer" target="_blank">
        Open on {selected.job.board === "linkedin" ? "LinkedIn" : "JobStreet PH"}</a></p>
      <p>This selection stays here for ten minutes. It cannot queue an application or change the tracker.</p>
      <label>Public posting<textarea readOnly rows={5} value={selected.job.description} /></label>
      {options?.cv && options.evidence.length && !options.paused
        ? <SelectedLetter key={options.cv} cv={options.cv} evidence={options.evidence} {...selected} />
        : <p>Connect ChatGPT, activate your CV and resume discovery to analyze this selection.</p>}
      <button type="button" onClick={() => setSelected(undefined)}>Clear selected posting</button>
    </> : <>
      {expired && <p role="status">Selection expired. Select the posting again.</p>}
      <p>Load <code>extensions/job-assistant</code> as an unpacked Chrome extension. Click its icon on this tab and choose
        <strong> Link this workspace</strong>. Keep this tab open.</p>
      <p>On an individual public LinkedIn or JobStreet PH job, click the extension and choose
        <strong> Send public posting to workspace</strong>. Return here to choose CV evidence and generate a letter.</p>
    </>}
  </details>;
}

function SelectedLetter({ job, cv, evidence, until }: { job: Job; cv: string; evidence: string[]; until: number }) {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<Assessment>();
  const [approved, setApproved] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  async function analyze(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const selected = data.getAll("excerpt");
    if (!selected.length || selected.length > 30) {
      setError(new Error("Select 1–30 CV excerpts.")); return;
    }
    setError(undefined);
    setPending(true);
    const request = new AbortController();
    abort.current = request;
    try {
      const response = await api.json<Assessment>("/job-ai/selected", {
        method: "POST", signal: request.signal, body: { ...job, cv, consent: data.has("consent"), evidence: selected },
      });
      if (!request.signal.aborted && Date.now() < until) setResult(response);
    } catch (cause) { setError(cause); } finally { setPending(false); }
  }

  if (result) return <section data-job={job.url} data-until={until}>
    <h3>{result.findings.fit === "recommend" ? "Recommended" : "Review suggested"}</h3>
    <p>{result.findings.summary}</p><p>{result.findings.gaps}</p>
    <label>Cover letter<textarea rows={8} readOnly data-approved-letter={approved ? "yes" : undefined} value={result.letter} /></label>
    <label className="choice"><input type="checkbox" checked={approved} onChange={event => setApproved(event.target.checked)} />
      Allow the linked extension to retrieve this letter for this job.</label>
    {approved && <p role="status">Return to the job tab and click Get approved letter. You submit the application.</p>}
  </section>;
  return <form onSubmit={event => void analyze(event)}>
    <fieldset disabled={pending}>
      <legend>CV evidence for this posting</legend>
      <div className="job-evidence">{evidence.map(text => <label className="choice" key={text}>
        <input type="checkbox" name="excerpt" value={text} />{text}</label>)}</div>
      <label className="choice"><input type="checkbox" name="consent" required />
        Share public job details and my selected evidence with ChatGPT for one assessment and cover letter.</label>
      <Feedback error={error} />
      <button type="submit" className="primary">{pending ? "Analyzing…" : "Analyze selected job"}</button>
    </fieldset>
  </form>;
}
