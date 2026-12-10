import type { CandidateApi } from "./candidate.ts";

export interface Profile {
  user_id: string;
  full_name: string | null;
  time_zone: string;
  daily_email_cap: number;
  active_cv_version_id: string | null;
  version: number;
}

export async function readProfile(api: CandidateApi, signal?: AbortSignal) {
  const profile = await api.json<Profile>("/profile", { signal });
  if (api.owner !== "local" && profile.user_id !== api.owner) throw new Error("The profile does not match the signed-in account.");
  return profile;
}

export const profileQuery = (api: CandidateApi) => ({
  queryKey: ["profile", api.owner], queryFn: ({ signal }: { signal: AbortSignal }) => readProfile(api, signal), staleTime: 30_000,
});
