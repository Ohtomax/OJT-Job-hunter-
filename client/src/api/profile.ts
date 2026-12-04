import type { Session } from "@supabase/supabase-js";
import type { CandidateSession } from "../features/auth/session.ts";

interface Profile {
  user_id: string;
  full_name: string | null;
  time_zone: string;
  daily_email_cap: number;
  active_cv_version_id: string | null;
  version: number;
}

export async function fetchProfile(apiBase: string, session: Session, auth: CandidateSession, signal?: AbortSignal) {
  const load = (token: string) => fetch(`${apiBase.replace(/\/$/, "")}/profile`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal,
  });
  let response = await load(session.access_token);
  if (response.status === 401) {
    const refreshed = await auth.refresh();
    if (refreshed?.user.id === session.user.id) response = await load(refreshed.access_token);
  }
  if (response.status === 401) {
    if (!signal?.aborted && (await auth.getSession())?.user.id === session.user.id) {
      await auth.signOut().catch(() => {});
    }
    throw new Error("Your candidate session ended. Please sign in again.");
  }
  if (!response.ok) throw new Error("Your profile is temporarily unavailable.");
  const profile = await response.json() as Profile;
  if (profile.user_id !== session.user.id) throw new Error("The profile does not match the signed-in account.");
  return profile;
}
