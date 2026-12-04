import type { Session, SupabaseClient } from "@supabase/supabase-js";

const recoveryKey = "ojt-auth-recovery";
export type CallbackResult = "sign_in" | "workspace" | "password" | "invalid";

export function createCandidateSession(client: SupabaseClient, storage: Storage, callbackUrl: string) {
  const signUp = async (email: string, password: string) => {
    storage.removeItem(recoveryKey);
    const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: callbackUrl } });
    if (error) throw new Error("We couldn’t create the account. Check your details or try signing in.");
    return data.session;
  };

  const signIn = async (email: string, password: string) => {
    const { error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw new Error("Sign-in failed. Check your email, password, and confirmation status.");
    storage.removeItem(recoveryKey);
  };

  const requestRecovery = async (email: string) => {
    storage.setItem(recoveryKey, "1");
    const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: callbackUrl });
    if (error) {
      storage.removeItem(recoveryKey);
      throw new Error("We couldn’t request a recovery email. Try again.");
    }
  };

  const completeCallback = async (url: URL, cleanAddress: (path: string) => void): Promise<CallbackResult> => {
    const code = url.searchParams.get("code");
    const failed = url.searchParams.has("error") || url.searchParams.has("error_code");
    cleanAddress(url.pathname);
    if (!code) return failed ? "invalid" : "sign_in";
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    if (error || !data.session) {
      storage.removeItem(recoveryKey);
      return "invalid";
    }
    return storage.getItem(recoveryKey) === "1" ? "password" : "workspace";
  };

  const verifyEmailCode = async (email: string, token: string, recovery: boolean) => {
    const { data, error } = await client.auth.verifyOtp({ email, token, type: recovery ? "recovery" : "signup" });
    if (error || !data.session) throw new Error("That code is invalid or expired.");
    if (recovery) storage.setItem(recoveryKey, "1");
    else storage.removeItem(recoveryKey);
  };

  const updatePassword = async (password: string) => {
    if (storage.getItem(recoveryKey) !== "1") throw new Error("Start a new password recovery request.");
    const { error } = await client.auth.updateUser({ password });
    if (error) throw new Error("The new password could not be saved.");
    storage.removeItem(recoveryKey);
  };

  const signOut = async () => {
    storage.removeItem(recoveryKey);
    const { error } = await client.auth.signOut({ scope: "local" });
    if (error) throw new Error("Sign-out could not be confirmed. Close this tab to clear its session.");
  };

  return {
    signUp, signIn, requestRecovery, completeCallback, verifyEmailCode, updatePassword, signOut,
    recoveryInProgress: () => storage.getItem(recoveryKey) === "1",
    getSession: async () => (await client.auth.getSession()).data.session,
    subscribe: (listener: (session: Session | null) => void) =>
      client.auth.onAuthStateChange((_event, session) => listener(session)).data.subscription,
    refresh: async () => {
      const { data, error } = await client.auth.refreshSession();
      return error ? null : data.session;
    },
  };
}

export type CandidateSession = ReturnType<typeof createCandidateSession>;
