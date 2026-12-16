import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { ChatgptControls } from "../../components/ui/chatgpt-controls.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

const states = {
  disabled: "Setup required", restore_hold: "Paused after restore", disconnected: "Connect to start",
  ready: "Ready", watching: "Watching for matches", analyzing: "Analyzing", stopped: "Stopped",
  request_cap: "Request cap reached", usage_limit: "ChatGPT usage limit reached",
  unavailable: "Stopped after an error", review_needed: "Too many requests need review",
};
type Status = { state: keyof typeof states; limit: number; attempted: number; completed: number; skipped: number };
export type Analysis = {
  fit: "strong" | "possible" | "weak"; need: string; evidence: string; rationale: string;
  gap: string; skills: string[]; question: string; draft: string;
};

export function LeadAutomation({ module }: { module: "freelancer" | "facebook" }) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const path = "/lead-ai/" + module;
  const key = ["lead-ai", api.owner, module];
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.json<Status>(path, { signal }), retry: false,
    refetchInterval: current => ["watching", "analyzing"].includes(current.state.data?.state ?? "") ? 5000 : 30_000,
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const previous = useRef<number | undefined>(undefined);
  const status = query.data;
  const running = status?.state === "watching" || status?.state === "analyzing";
  const disconnected = status?.state === "disconnected";
  useEffect(() => {
    if (disconnected) void cache.invalidateQueries({ queryKey: ["chatgpt-connection", api.owner] });
  }, [api.owner, cache, disconnected]);
  useEffect(() => {
    if (!status) return;
    if (previous.current !== undefined && previous.current !== status.completed) {
      void cache.invalidateQueries({ queryKey: ["leads", api.owner, module] });
      void cache.invalidateQueries({ queryKey: ["lead", api.owner] });
    }
    previous.current = status.completed;
  }, [api.owner, cache, module, status]);

  async function change(form?: FormData) {
    setPending(true);
    setError(undefined);
    try {
      const updated = await api.json<Status>(path, form ? {
        method: "POST", body: { consent: form.has("consent"), limit: Number(form.get("limit")),
          skills: String(form.get("skills")).split(/[\n,]/).map(text => text.trim()).filter(Boolean) },
      } : { method: "DELETE" });
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, updated);
    } catch (cause) {
      setError(cause);
      await query.refetch();
    } finally { setPending(false); }
  }
  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void change(new FormData(event.currentTarget));
  }

  const name = module === "freelancer" ? "Freelancer projects" : "Facebook requests";
  return <details className="panel lead-automation">
    <summary>ChatGPT Plus analysis <span className="health" data-state={running ? "running" : undefined}>
      {status ? states[status.state] : query.isError ? "Unavailable" : "Checking…"}
    </span>{!!status?.completed && <span> · {status.completed} analyzed</span>}</summary>
    <Feedback error={query.error ?? error} />
    {status?.state === "disabled" && <p>Start the local app with <code>CHATGPT_PLUS_LOCAL=1</code> to connect your ChatGPT plan.</p>}
    {status && !["disabled", "restore_hold"].includes(status.state) && <>
      <p>Analyze current and new matched {name} in the background. Review the client's needs, skill fit, scope risks and a suggested reply. Nothing is sent to clients.</p>
      <div className="actions"><ChatgptControls disabled={pending} onChange={() => void query.refetch()} /></div>
      {status.limit > 0 && <p role="status">{status.attempted} of {status.limit} requests used · {status.completed} analyzed · {status.skipped} skipped</p>}
      {status.skipped > 0 && <p>Skipped items lacked safe evidence, changed during review or returned an unusable answer. Local drafts remain available.</p>}
      {running ? <button disabled={pending} type="button" onClick={() => void change()}>Stop analysis</button>
        : status.state !== "disconnected" && <form onSubmit={start}>
          <label>Skills to share (optional)
            <textarea name="skills" placeholder="React, WordPress, UI design" rows={2} maxLength={1000} />
          </label>
          <label>Request cap for this run<input type="number" min="1" max="50" required defaultValue="10" name="limit" /></label>
          <p>Enter up to 20 skills separated by commas or line breaks. A strong fit requires a skill in common. Analysis uses your shared ChatGPT allowance until the cap, disconnection or restart.</p>
          <label className="choice"><input type="checkbox" name="consent" required />
            I authorize sharing permitted {name} excerpts, reply type and these skills with OpenAI. Excerpts may contain personal details.</label>
          <div className="actions"><button disabled={pending} className="primary">Start automatic analysis</button></div>
        </form>}
    </>}
  </details>;
}

export function AnalysisPanel({ analysis, useDraft }: { analysis: Analysis; useDraft?: () => void }) {
  return <section className="lead-insight">
    <h3>ChatGPT analysis <span className="health" data-fit={analysis.fit}>{analysis.fit} fit</span></h3>
    <p>{analysis.need}</p>
    <blockquote>{analysis.evidence}</blockquote>
    <h4>Why this fit</h4>
    <p>{analysis.rationale}</p>
    {analysis.skills.length > 0 && <p>Skills in common · {analysis.skills.join(", ")}</p>}
    <h4>What to clarify</h4>
    <p>{analysis.gap}</p>
    {useDraft && <>
      <h4>Suggested draft</h4>
      <p>{analysis.draft}</p>
      <button type="button" onClick={useDraft}>Use suggestion in editor</button>
      <p><small>This replaces the text in the editor only. Check the details against the original request before saving.</small></p>
    </>}
  </section>;
}
