import { useState, type FormEvent } from "react";
import { dueLabel, methodLabel, outcomeLabel, workflowLabel } from "./tracker-labels.ts";

function SelectFilter({ name, label, options }: { name: string; label: string; options: Record<string, string> }) {
  return <label>{label}<select name={name} defaultValue=""><option value="">All</option>
    {Object.entries(options).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
  </select></label>;
}

export function TrackerFilters({ platforms, apply }: { platforms: string[]; apply: (values: Record<string, string>) => void }) {
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries([...new FormData(event.currentTarget)].map(([key, value]) => [key, String(value).trim()])
      .filter(([, value]) => value));
    const badScore = values.min_score && values.max_score && Number(values.min_score) > Number(values.max_score);
    const badDate = values.applied_from && values.applied_to && values.applied_from > values.applied_to;
    if (badScore || badDate) {
      setError(badScore ? "The minimum score must be at or below the maximum score." : "The start date must be at or before the end date.");
      return;
    }
    if (values.platform) values.platform = values.platform.toLowerCase();
    setError("");
    apply(values);
  }

  return <form className="tracker-filters" onSubmit={submit} aria-label="Application filters">
    <div className="filter-fields">
      <label>Search company or role<input name="q" type="search" maxLength={120} placeholder="Search applications" /></label>
      <label>Platform<input name="platform" list="tracker-platforms" maxLength={50} pattern="[A-Za-z0-9_\-]{1,50}" placeholder="All platforms" /></label>
      <datalist id="tracker-platforms">{platforms.map(platform => <option key={platform} value={platform} />)}</datalist>
      <SelectFilter name="status" label="Outcome" options={outcomeLabel} />
      <SelectFilter name="due" label="Follow-up timing" options={dueLabel} />
    </div>
    <details><summary>More filters</summary><div className="filter-fields">
      <SelectFilter name="workflow_state" label="Workflow" options={workflowLabel} />
      <SelectFilter name="method" label="Application method" options={methodLabel} />
      <label>Minimum score<input name="min_score" type="number" min={0} max={100} step={1} /></label>
      <label>Maximum score<input name="max_score" type="number" min={0} max={100} step={1} /></label>
      <label>Applied from<input name="applied_from" type="date" /></label>
      <label>Applied through<input name="applied_to" type="date" /></label>
    </div></details>
    {error && <p role="alert" className="feedback">{error}</p>}
    <div className="actions">
      <button type="submit">Apply filters</button>
      <button type="button" onClick={event => { event.currentTarget.form?.reset(); setError(""); apply({}); }}>Clear filters</button>
    </div>
  </form>;
}
