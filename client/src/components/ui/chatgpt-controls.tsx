import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "./feedback.tsx";

type Connection = { enabled: boolean; connected: boolean; connecting: boolean };

const connectionPath = "/chatgpt/connection";
export function useChatgptConnection() {
  const api = useWorkspace();
  return useQuery({ queryKey: ["chatgpt-connection", api.owner],
    queryFn: ({ signal }) => api.json<Connection>(connectionPath, { signal }), retry: false,
  });
}

export function ChatgptControls({ disabled, onDisconnect, onChange }: {
  disabled: boolean; onDisconnect?: () => void; onChange?: () => void;
}) {
  const api = useWorkspace();
  const connection = useChatgptConnection();
  const [authorizationUrl, setAuthorizationUrl] = useState("");
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError(undefined);
    try { await action(); } catch (cause) { setError(cause); } finally { setPending(false); onChange?.(); }
  }

  async function checkConnection() {
    const { data } = await connection.refetch({ throwOnError: true });
    if (data?.connected || !data?.connecting) setAuthorizationUrl("");
    if (!data?.connected) throw new Error(data?.connecting
      ? "Finish sign-in in the ChatGPT tab, then check again." : "ChatGPT is disconnected. Start sign-in again to connect.");
  }

  async function begin() {
    const { authorization_url } = await api.json<{ authorization_url: string }>("/chatgpt/connect", { method: "POST" });
    const url = new URL(authorization_url);
    if (url.origin !== "https://auth.openai.com" || url.pathname !== "/api/accounts/authorize") throw new Error("The ChatGPT sign-in URL is invalid.");
    setAuthorizationUrl(url.href);
    await connection.refetch();
  }

  async function disconnect() {
    await api.json<void>(connectionPath, { method: "DELETE" });
    setAuthorizationUrl("");
    onDisconnect?.();
    await connection.refetch({ throwOnError: true });
  }

  const status = connection.data;
  if (!status?.enabled) return null;
  const busy = disabled || pending || connection.isFetching;
  return <>
    {!authorizationUrl && !status.connected && !status.connecting &&
      <button type="button" disabled={busy} onClick={() => void perform(begin)}>Connect ChatGPT</button>}
    {authorizationUrl && !status.connected && <a href={authorizationUrl} target="_blank" rel="noopener noreferrer">Continue with ChatGPT (opens a new tab)</a>}
    {!status.connected && (authorizationUrl || status.connecting) &&
      <button type="button" disabled={busy} onClick={() => void perform(checkConnection)}>Check connection</button>}
    {(status.connected || status.connecting || authorizationUrl) &&
      <button type="button" disabled={busy} onClick={() => void perform(disconnect)}>{status.connected ? "Disconnect ChatGPT" : "Cancel sign-in"}</button>}
    <Feedback error={error ?? connection.error} />
  </>;
}
