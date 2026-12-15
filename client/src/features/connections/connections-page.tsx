import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";

type Connection = { status: "disconnected" | "connected" | "reauth_required"; mailbox_email: string | null;
  connected_at: string | null; last_sync_at: string | null; mode?: "fixture" | "sandbox" | "live" };

const connectionStatus = { disconnected: "Disconnected", connected: "Connected", reauth_required: "Reconnect required" };

export function ConnectionsPage() {
  const api = useWorkspace();
  const cache = useQueryClient();
  const queryKey = ["gmail", api.owner];
  const connection = useQuery({ queryKey, queryFn: ({ signal }) => api.json<Connection>("/gmail/connection", { signal }) });
  const [params, setParams] = useSearchParams();
  const [result, setResult] = useState(() => params.get("gmail"));
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (params.has("gmail")) {
      const clean = new URLSearchParams(params);
      clean.delete("gmail");
      setParams(clean, { replace: true });
    }
  }, [params, setParams]);

  async function connect() {
    setPending(true);
    setResult(null);
    setError(undefined);
    try {
      const { authorization_url } = await api.json<{ authorization_url: string }>("/gmail/connect", { method: "POST", body: {} });
      const destination = new URL(authorization_url);
      if (destination.origin !== "https://accounts.google.com" || destination.pathname !== "/o/oauth2/v2/auth") {
        throw new Error("Google consent returned an unexpected location.");
      }
      window.location.assign(destination.href);
    } catch (cause) {
      setError(cause);
      setPending(false);
    }
  }

  async function disconnect() {
    setPending(true);
    setResult(null);
    setError(undefined);
    try {
      await api.request("/gmail/connection", { method: "DELETE" });
      cache.setQueryData<Connection>(queryKey, { status: "disconnected", mailbox_email: null, connected_at: null, last_sync_at: null });
      setConfirming(false);
      setResult("disconnected");
      await connection.refetch();
    } catch (cause) {
      setError(cause);
    } finally {
      setPending(false);
    }
  }

  return <main className="workspace-main">
    <h1>Gmail connection</h1>
    <Panel title="Application mailbox" icon="mail">
      <p>Gmail access lets OJT Job Hunter send eligible applications and read tracked conversations to surface replies and next steps.</p>
      {connection.isPending && <p role="status">Checking Gmail connection…</p>}
      <Feedback error={connection.error} retry={() => void connection.refetch()} />
      {connection.error && connection.data && <p>Last loaded {new Date(connection.dataUpdatedAt).toLocaleString()}.</p>}
      {connection.data?.mode === "sandbox" && <p role="status">Gmail sandbox mode sends only to designated test recipients.</p>}
      {connection.data?.mode === "live" && <p role="status">Live Gmail mode sends eligible applications after you connect a mailbox.</p>}
      {connection.data?.mode === "fixture" && <p role="status">Simulation mode. No Gmail requests are made.</p>}
      {connection.data && connection.data.mode !== "fixture" && <dl className="summary-list">
        <div><dt>Status</dt><dd>{connectionStatus[connection.data.status]}</dd></div>
        {connection.data.mailbox_email && <div><dt>Mailbox</dt><dd>{connection.data.mailbox_email}</dd></div>}
        {connection.data.last_sync_at && <div><dt>Last successful sync</dt><dd>{new Date(connection.data.last_sync_at).toLocaleString()}</dd></div>}
      </dl>}
      {result === "connected" && connection.data?.status === "connected" && <p role="status">Gmail connected.</p>}
      {result === "cancelled" && <p role="status">Google consent was cancelled.</p>}
      {(result === "failed" || (result === "connected" && connection.isSuccess && connection.data.status !== "connected"))
        && <p role="alert">The Gmail connection could not be confirmed. Try connecting again.</p>}
      {result === "disconnected" && <p role="status">Gmail disconnected. Existing application history stays available.</p>}
      <Feedback error={error} />
      <div className="actions">
        {connection.data && connection.data.mode !== "fixture" && connection.data.status !== "connected" && <button type="button" disabled={pending}
          onClick={() => void connect()}>{connection.data.status === "reauth_required" ? "Reconnect Gmail" : "Connect Gmail"}</button>}
        {connection.data && connection.data.mode !== "fixture" && connection.data.status !== "disconnected" && !confirming
          && <button type="button" disabled={pending} onClick={() => setConfirming(true)}>Disconnect Gmail</button>}
        {confirming && <>
          <button type="button" disabled={pending} onClick={() => void disconnect()}>Confirm disconnect</button>
          <button type="button" disabled={pending} onClick={() => setConfirming(false)}>Cancel</button>
        </>}
        {connection.data && connection.data.mode !== "fixture" && <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener noreferrer">Manage Google access</a>}
      </div>
    </Panel>
  </main>;
}
