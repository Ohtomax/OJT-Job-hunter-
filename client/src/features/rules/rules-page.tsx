import { useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, type InfiniteData } from "@tanstack/react-query";
import { ApiError, type CandidateApi } from "../../api/candidate.ts";
import { profileQuery } from "../../api/profile.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, FieldError, Panel } from "../../components/ui/feedback.tsx";

const workModes = ["remote", "hybrid", "onsite"] as const;
type ExecutionMode = "approval_queue" | "auto_send";
type Rule = {
  id: string; version: number; name: string; enabled: boolean; mode: ExecutionMode;
  target_titles: string[]; required_keywords: string[]; excluded_keywords: string[]; locations: string[];
  work_modes: (typeof workModes)[number][]; min_match_score: number; daily_email_cap: number; created_at: string;
};
type RulePage = { items: Rule[]; next_cursor: string | null };
const modeLabel = { approval_queue: "Approval Queue", auto_send: "Auto-Send" };
const modeCaption = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site" };
const phraseFields = {
  target_titles: "Target role titles", required_keywords: "Required keywords", excluded_keywords: "Excluded keywords", locations: "Locations",
};
type PhraseField = keyof typeof phraseFields;
const phrases = (form: FormData, name: PhraseField) => String(form.get(name) ?? "").split(/\r?\n/).map(value => value.trim()).filter(Boolean);

function RuleForm({ api, rule, profileCap, onSaved, reload }: { api: CandidateApi; rule: Rule | null; profileCap: number | null;
  onSaved: (rule: Rule) => Promise<void>; reload: () => Promise<void> }) {
  const [creationId] = useState(() => crypto.randomUUID());
  const [mode, setMode] = useState(rule?.mode ?? "approval_queue");
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [cap, setCap] = useState(String(rule?.daily_email_cap ?? 5));
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [refreshError, setRefreshError] = useState<unknown>();
  const confirmAuto = mode === "auto_send" && (rule?.mode !== "auto_send" || (enabled && !rule.enabled));
  const stale = error instanceof ApiError && error.status === 409;
  const capNumber = /^\d+$/.test(cap) ? Number(cap) : null;
  const effective = profileCap === null || capNumber === null ? null : Math.min(profileCap, capNumber);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (stale || (confirmAuto && !confirmed)) return;
    const form = new FormData(event.currentTarget);
    const fields = {
      name: String(form.get("name")).trim(), enabled, mode, target_titles: phrases(form, "target_titles"),
      required_keywords: phrases(form, "required_keywords"), excluded_keywords: phrases(form, "excluded_keywords"),
      locations: phrases(form, "locations"), work_modes: form.getAll("work_modes"),
      min_match_score: Number(form.get("min_match_score")), daily_email_cap: Number(cap),
    };
    setPending(true);
    setError(undefined);
    try {
      const updated = await api.json<Rule>(rule ? `/rules/${rule.id}` : "/rules", {
        method: rule ? "PATCH" : "POST", retryAfterRefresh: true,
        body: rule ? { ...fields, expected_version: rule.version } : { ...fields, rule_id: creationId },
      });
      await onSaved(updated);
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  async function loadLatest() {
    setPending(true);
    setRefreshError(undefined);
    try { await reload(); } catch (cause) { setRefreshError(cause); } finally { setPending(false); }
  }

  return <form onSubmit={save}>
    <label>Rule name<input name="name" required maxLength={100} defaultValue={rule?.name ?? ""} />
      <FieldError error={error} field="name" /></label>
    <label className="choice"><input type="checkbox" checked={enabled} onChange={event => { setEnabled(event.target.checked); setConfirmed(false); }} />
      Rule enabled</label>
    <fieldset><legend>Matching criteria</legend>
      <p className="field-guidance" id="phrase-help">Enter one phrase per line. Target role titles are required.</p>
      {(Object.entries(phraseFields) as [PhraseField, string][]).map(([field, label]) => <label key={field}>{label}
        <textarea name={field} rows={2} required={field === "target_titles"} aria-describedby="phrase-help" defaultValue={rule?.[field].join("\n") ?? ""} />
        <FieldError error={error} field={field} /></label>)}
      <div className="choices" role="group" aria-label="Work modes">{workModes.map(work => <label className="choice" key={work}>
        <input name="work_modes" type="checkbox" value={work} defaultChecked={rule?.work_modes.includes(work)} />{modeCaption[work]}
      </label>)}</div>
      <FieldError error={error} field="work_modes" />
      <label>Minimum match score<input name="min_match_score" type="number" min={0} max={100} step={1} required defaultValue={rule?.min_match_score ?? 70} />
        <FieldError error={error} field="min_match_score" /></label>
    </fieldset>
    {api.owner === "local" && rule && <details className="field-guidance">
      <summary>LinkedIn and JobStreet discovery criteria</summary>
      <p>{rule.enabled ? "Enabled for evaluation" : "Disabled"} · {Math.max(70, rule.min_match_score)}% minimum skill coverage.
        Discovery requires part-time web development, remote work and eligibility in the Philippines.
        It checks related web developer titles and accepts Philippine locations beyond the saved city.
        Your required and excluded keywords still apply.</p>
      <p>Central Luzon and flexible hours get priority. Missing evidence remains visible.
        These boards never use the sending settings below.</p>
    </details>}
    <fieldset><legend>Application sending</legend>
      <div className="choices" role="radiogroup" aria-label="Execution mode">{(Object.entries(modeLabel) as [ExecutionMode, string][]).map(([value, label]) =>
        <label className="choice" key={value}><input name="mode" type="radio" value={value} checked={mode === value}
          onChange={() => { setMode(value); setConfirmed(false); }} />{label}</label>)}</div>
      <FieldError error={error} field="mode" />
      {confirmAuto && <label className="choice"><input type="checkbox" required checked={confirmed}
        onChange={event => setConfirmed(event.target.checked)} />Allow this rule to send eligible applications automatically</label>}
      <label>Rule daily email cap<input type="number" min={0} max={100} step={1} value={cap} required onChange={event => setCap(event.target.value)} />
        <FieldError error={error} field="daily_email_cap" /></label>
      <p className="field-guidance">Profile daily email cap {profileCap ?? "unavailable"}. {effective === 0 ? "Sending is paused by a cap."
        : effective !== null ? `This rule can use up to ${effective} sends per day within the shared profile limit.` : "The shared profile cap also applies."}</p>
    </fieldset>
    <Feedback error={error} />
    <Feedback error={refreshError} />
    {stale && <div className="actions"><button type="button" disabled={pending} onClick={() => void loadLatest()}>
      {rule ? "Load latest rule" : "Reload rule list"}</button></div>}
    <button type="submit" disabled={pending || stale || (confirmAuto && !confirmed)}>{pending ? "Saving…" : rule ? "Save rule" : "Create rule"}</button>
  </form>;
}

export function RulesPage() {
  const api = useWorkspace();
  const profile = useQuery(profileQuery(api));
  const rules = useInfiniteQuery<RulePage, Error, InfiniteData<RulePage>, string[], string>({
    queryKey: ["rules", api.owner], initialPageParam: "", getNextPageParam: last => last.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }) => api.json<RulePage>(`/rules${pageParam ? `?${new URLSearchParams({ cursor: pageParam })}` : ""}`, { signal }),
  });
  const [selection, setSelection] = useState<{ rule: Rule | null; key: number }>({ rule: null, key: 0 });
  const [notice, setNotice] = useState("");
  const items = rules.data?.pages.flatMap(page => page.items) ?? [];
  function select(rule: Rule | null) {
    setNotice("");
    setSelection(previous => ({ rule, key: previous.key + 1 }));
  }

  async function loadLatest() {
    const result = await rules.refetch({ throwOnError: true });
    const latest = result.data?.pages.flatMap(page => page.items).find(rule => rule.id === selection.rule?.id);
    select(latest ?? null);
    if (selection.rule && !latest) setNotice("This rule is no longer available in the loaded list.");
  }

  return <main className="workspace-main">
    <h1>Matching rules</h1>
    <div className="settings-grid rules-layout">
      <Panel title="Saved rules" icon="documents">
        <button type="button" onClick={() => select(null)}>New rule</button>
        {rules.isPending && <p role="status">Loading rules…</p>}
        <Feedback error={rules.error} retry={() => void rules.refetch()} />
        {rules.error && rules.data && <p>Last loaded {new Date(rules.dataUpdatedAt).toLocaleString()}.</p>}
        {rules.isSuccess && !items.length && <p>Create a rule to choose which roles to pursue.</p>}
        {!!items.length && <ul className="resource-list">{items.map(rule => <li key={rule.id}>
          <div><strong>{rule.name}</strong><p>{rule.enabled ? "Enabled" : "Disabled"} · {modeLabel[rule.mode]} · {rule.daily_email_cap}/day</p></div>
          <button type="button" aria-label={`Edit rule ${rule.name}`} onClick={() => select(rule)}>Edit</button>
        </li>)}</ul>}
        {rules.hasNextPage && <button type="button" disabled={rules.isFetching} onClick={() => void rules.fetchNextPage()}>Load more rules</button>}
      </Panel>
      <Panel title={selection.rule ? "Edit rule" : "New rule"} icon="rules">
        <Feedback error={profile.error} retry={() => void profile.refetch()} />
        {notice && <p role="status">{notice}</p>}
        <RuleForm key={selection.key} api={api} rule={selection.rule} profileCap={profile.data?.daily_email_cap ?? null}
          reload={loadLatest} onSaved={async saved => {
            select(saved);
            setNotice("Rule saved.");
            await rules.refetch();
          }} />
      </Panel>
    </div>
  </main>;
}
