import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";

type Budget = { currency: string; basis: "fixed" | "hourly"; min?: string | null; max?: string | null };
type Preferences = {
  version: number; include: string[]; exclude: string[]; skills: string[]; budgets: Budget[]; max_age_days: number | null;
};
const emptyBudget: Budget = { currency: "", basis: "fixed", min: "", max: "" };
const valueList = (value: FormDataEntryValue | null) => String(value ?? "").split("\n").map(item => item.trim()).filter(Boolean);

export function LeadPreferences({ module }: { module: "freelancer" | "facebook" }) {
  const api = useWorkspace();
  const client = useQueryClient();
  const path = `/lead-preferences/${module}`;
  const queryKey = ["lead-preferences", api.owner, module];
  const query = useQuery({ queryKey, queryFn: ({ signal }) => api.json<Preferences>(path, { signal }) });
  return <Panel title="Matching preferences" icon="rules">
    <Feedback error={query.error} />
    {query.isLoading && <p>Loading preferences…</p>}
    {query.data && <PreferencesForm key={query.data.version} data={query.data}
      save={async values => {
        const result = await api.json<Preferences>(path, { method: "PATCH", body: values });
        client.setQueryData(queryKey, result);
        await client.invalidateQueries({ queryKey: ["leads", api.owner, module] });
      }} reload={() => query.refetch()} />}
  </Panel>;
}

function PreferencesForm({ data, save, reload }: {
  data: Preferences; save: (input: Record<string, unknown>) => Promise<void>; reload: () => Promise<unknown>;
}) {
  const [budgets, setBudgets] = useState(data.budgets);
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  function editBudget(index: number, patch: Partial<Budget>) {
    setBudgets(current => current.map((item, offset) => offset === index ? { ...item, ...patch } : item));
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const age = form.get("age");
    setPending(true);
    setError(undefined);
    try {
      await save({ expected_version: data.version, include: valueList(form.get("include")), exclude: valueList(form.get("exclude")),
        skills: valueList(form.get("skills")), max_age_days: age ? Number(age) : null,
        budgets: budgets.map(budget => ({
          currency: budget.currency.trim().toUpperCase(), basis: budget.basis, min: budget.min || null, max: budget.max || null,
        })) });
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }
  return <form className="lead-preferences" onSubmit={submit}>
    <p>Enter one phrase or skill per line.</p>
    <label>Include phrases<textarea name="include" rows={2} defaultValue={data.include.join("\n")} /></label>
    <label>Exclude phrases<textarea name="exclude" rows={2} defaultValue={data.exclude.join("\n")} /></label>
    <label>Required skills<textarea name="skills" rows={2} defaultValue={data.skills.join("\n")} /></label>
    <label>Maximum posting age in days<input name="age" type="number" min={1} max={365} defaultValue={data.max_age_days ?? ""} /></label>
    {budgets.map((budget, index) => <fieldset key={index}>
      <legend>Budget filter {index + 1}</legend>
      <label>Currency code<input value={budget.currency} maxLength={3} pattern="[A-Za-z]{3}" placeholder="PHP" required
        onChange={event => editBudget(index, { currency: event.currentTarget.value })} /></label>
      <label>Billing basis<select value={budget.basis} onChange={event => editBudget(index, {
        basis: event.currentTarget.value === "hourly" ? "hourly" : "fixed",
      })}><option value="fixed">Fixed price</option><option value="hourly">Hourly</option></select></label>
      <label>Minimum amount<input value={budget.min ?? ""} type="number" min={0} step="0.0001"
        onChange={event => editBudget(index, { min: event.currentTarget.value })} /></label>
      <label>Maximum amount<input value={budget.max ?? ""} type="number" min={0} step="0.0001"
        onChange={event => editBudget(index, { max: event.currentTarget.value })} /></label>
      <button type="button" onClick={() => setBudgets(current => current.filter((_, offset) => offset !== index))}>Remove budget filter</button>
    </fieldset>)}
    <div className="actions">
      <button type="button" disabled={budgets.length >= 20} onClick={() => setBudgets(current => [...current, emptyBudget])}>Add budget filter</button>
      <button type="submit" disabled={pending}>{pending ? "Saving…" : "Save preferences"}</button>
    </div>
    <Feedback error={error} retry={() => void reload()} />
  </form>;
}
