import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createClient, type Session } from "@supabase/supabase-js";
import { fetchProfile } from "../api/profile.ts";
import { createCandidateSession, type CandidateSession } from "../features/auth/session.ts";
import "./styles.css";

const authUrl = import.meta.env.VITE_SUPABASE_URL;
const publicKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const apiBase = import.meta.env.VITE_API_BASE_URL;
const queryClient = new QueryClient();
const root = createRoot(document.getElementById("root")!);

type Mode = "sign_in" | "sign_up" | "recovery" | "confirm" | "recovery_code" | "password";

function AuthForm({ auth, initialMode, notice }: {
  auth: CandidateSession; initialMode: Mode; notice?: string;
}) {
  const navigate = useNavigate();
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState(notice ?? "");
  const [pending, setPending] = useState(false);
  const needsCode = mode === "confirm" || mode === "recovery_code";
  const needsPassword = mode === "sign_in" || mode === "sign_up" || mode === "password";
  const titles = {
    sign_in: "Sign in", sign_up: "Create account", recovery: "Recover your account",
    confirm: "Confirm your email", recovery_code: "Enter your recovery code", password: "Set a new password",
  };

  function switchMode(next: Mode) {
    setMode(next);
    setMessage("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get("password") ?? "");
    setPending(true);
    setMessage("");
    try {
      if (mode === "sign_in") {
        await auth.signIn(email, password);
        navigate("/profile", { replace: true });
      } else if (mode === "sign_up") {
        if (await auth.signUp(email, password)) navigate("/profile", { replace: true });
        else {
          setMode("confirm");
          setMessage("Check your email for a confirmation link or code.");
        }
      } else if (mode === "recovery") {
        await auth.requestRecovery(email);
        setMode("recovery_code");
        setMessage("Check your email for a recovery link or code.");
      } else if (needsCode) {
        const recovering = mode === "recovery_code";
        await auth.verifyEmailCode(email, String(fields.get("code") ?? ""), recovering);
        if (recovering) setMode("password");
        else navigate("/profile", { replace: true });
      } else {
        await auth.updatePassword(password);
        navigate("/profile", { replace: true });
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The request could not be completed.");
    } finally {
      setPending(false);
    }
  }

  return <main>
    <h1>{titles[mode]}</h1>
    <form key={mode} onSubmit={submit}>
      {mode !== "password" && <label>Email
        <input autoComplete="email" name="email" type="email" required value={email} onChange={event => setEmail(event.target.value)} />
      </label>}
      {needsPassword && <label>{mode === "password" ? "New password" : "Password"}
        <input autoComplete={mode === "sign_in" ? "current-password" : "new-password"} name="password" type="password" required />
      </label>}
      {needsCode && <label>Email code
        <input name="code" autoComplete="one-time-code" inputMode="numeric" required />
      </label>}
      <button type="submit" disabled={pending}>{pending ? "Please wait…" : titles[mode]}</button>
    </form>
    {message && <p role="status">{message}</p>}
    <nav aria-label="Account options">
      {mode === "sign_in" ? <>
        <button type="button" onClick={() => switchMode("sign_up")}>Create account</button>
        <button type="button" onClick={() => switchMode("recovery")}>Forgot password?</button>
        <button type="button" onClick={() => switchMode("confirm")}>Enter confirmation code</button>
        <button type="button" onClick={() => switchMode("recovery_code")}>Enter recovery code</button>
      </> : <button type="button" onClick={() => {
        switchMode("sign_in");
        navigate("/sign-in", { replace: true, state: null });
      }}>Back to sign in</button>}
    </nav>
  </main>;
}

function ProfileView({ auth, session, base }: { auth: CandidateSession; session: Session; base: string }) {
  const [error, setError] = useState("");
  const profile = useQuery({
    queryKey: ["profile", session.user.id],
    queryFn: ({ signal }) => fetchProfile(base, session, auth, signal),
    staleTime: 30_000,
    retry: false,
  });
  return <main>
    <h1>Candidate profile</h1>
    {profile.isPending && <p role="status">Loading profile…</p>}
    {profile.error && <p role="alert">{profile.error.message}</p>}
    {profile.data && <dl>
      <dt>Name</dt><dd>{profile.data.full_name ?? "Not set"}</dd>
      <dt>Time zone</dt><dd>{profile.data.time_zone}</dd>
      <dt>Daily email cap</dt><dd>{profile.data.daily_email_cap}</dd>
    </dl>}
    {error && <p role="alert">{error}</p>}
    <button type="button" onClick={() => void auth.signOut().catch((cause: Error) => setError(cause.message))}>Sign out</button>
  </main>;
}

function SessionRoutes({ auth, base }: { auth: CandidateSession; base: string }) {
  const navigate = useNavigate();
  const previousUserId = useRef<string | undefined>(undefined);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    function update(next: Session | null) {
      if (!active) return;
      if (previousUserId.current && previousUserId.current !== next?.user.id) queryClient.clear();
      previousUserId.current = next?.user.id;
      setSession(next);
    }
    const subscription = auth.subscribe(update);
    if (window.location.pathname === "/auth/callback") {
      void auth.completeCallback(new URL(window.location.href), path => window.history.replaceState(null, "", path))
        .then(result => {
          if (!active) return;
          if (result === "invalid") setNotice("This link could not be verified. Enter the code from your email.");
          navigate(result === "password" ? "/reset-password" : result === "workspace" ? "/profile" : "/sign-in", { replace: true });
        })
        .catch(() => {
          if (!active) return;
          setNotice("The email link could not be verified. Try entering the email code.");
          navigate("/sign-in", { replace: true });
        });
    }
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [auth, navigate]);

  if (session === undefined) return <main><p role="status">Checking your session…</p></main>;
  return <Routes>
    <Route path="/profile" element={session
      ? auth.recoveryInProgress() ? <Navigate to="/reset-password" replace /> : <ProfileView session={session} auth={auth} base={base} />
      : <Navigate to="/sign-in" replace />} />
    <Route path="/sign-in" element={<AuthForm key="sign-in" auth={auth} initialMode="sign_in" notice={notice} />} />
    <Route path="/reset-password" element={session && auth.recoveryInProgress()
      ? <AuthForm key="reset-password" auth={auth} initialMode="password" />
      : <Navigate to="/sign-in" replace />} />
    <Route path="/auth/callback" element={<main><p role="status">Verifying your email link…</p></main>} />
    <Route path="*" element={<Navigate to={session ? "/profile" : "/sign-in"} replace />} />
  </Routes>;
}

if (!authUrl || !publicKey || !apiBase) {
  root.render(<main><h1>OJT Job Hunter</h1><p role="alert">The candidate workspace is missing its local configuration.</p></main>);
} else {
  const client = createClient(authUrl, publicKey, {
    auth: { flowType: "pkce", storage: window.sessionStorage, persistSession: true, detectSessionInUrl: false },
  });
  const auth = createCandidateSession(client, window.sessionStorage, new URL("/auth/callback", window.location.origin).href);
  root.render(<QueryClientProvider client={queryClient}>
    <BrowserRouter><SessionRoutes auth={auth} base={apiBase} /></BrowserRouter>
  </QueryClientProvider>);
}
