import { useEffect, useState } from "react";
import { NavLink, Outlet, useOutletContext } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createCandidateApi, type CandidateApi } from "../api/candidate.ts";
import type { CandidateSession } from "../features/auth/session.ts";

export function useWorkspace() {
  return useOutletContext<CandidateApi>();
}

export function Workspace({ auth, base, owner }: { auth?: CandidateSession; base: string; owner?: string }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  const [api] = useState(() => createCandidateApi(base, owner, auth));
  const [error, setError] = useState("");
  const [signingOut, setSigningOut] = useState(false);
  useEffect(() => () => client.clear(), [client]);

  async function signOut() {
    if (!auth) return;
    setSigningOut(true);
    setError("");
    try {
      await auth.signOut();
      client.clear();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Sign-out could not be confirmed.");
      setSigningOut(false);
    }
  }

  return <QueryClientProvider client={client}>
    <header className="workspace-header">
      <NavLink to="/profile" className="workspace-brand">OJT Job Hunter</NavLink>
      <nav aria-label="Workspace">
        {!auth && <NavLink to="/dashboard">Dashboard</NavLink>}
        <NavLink to="/profile">Profile &amp; CV</NavLink>
        <NavLink to="/documents">OJT Documents</NavLink>
        <NavLink to="/settings/connections">Gmail</NavLink>
        <NavLink to="/rules">Rules</NavLink>
        <NavLink to="/approval">Approval</NavLink>
        <NavLink to="/portal">Portal</NavLink>
        <NavLink to="/tracker">Tracker</NavLink>
        {!auth && <><NavLink to="/sources">Sources</NavLink><NavLink to="/automation">Automation Center</NavLink>
          <NavLink to="/freelancer">Freelancer Hunter</NavLink><NavLink to="/facebook">Facebook Client Hunter</NavLink></>}
      </nav>
      {auth && <button type="button" disabled={signingOut} onClick={() => void signOut()}>Sign out</button>}
    </header>
    {error && <p className="workspace-error" role="alert">{error}</p>}
    {!signingOut && <Outlet context={api} />}
  </QueryClientProvider>;
}
