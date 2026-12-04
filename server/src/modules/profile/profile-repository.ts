import type { PoolClient } from "pg";
import type { ProfilePatch } from "./profile-validator.js";

interface ProfileRow {
  user_id: string;
  full_name: string | null;
  time_zone: string;
  daily_email_cap: number;
  active_cv_version_id: string | null;
  version: string;
}

export type Profile = Omit<ProfileRow, "version"> & { version: number };

export async function provisionProfile(database: PoolClient): Promise<void> {
  await database.query("select app.provision_profile()");
}

export async function readProfile(database: PoolClient, userId: string): Promise<Profile> {
  const { rows } = await database.query<ProfileRow>(
    `select user_id, full_name, time_zone, daily_email_cap, active_cv_version_id, version
     from app.profiles where user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) throw new Error("The candidate profile could not be loaded.");
  const version = Number(row.version);
  if (!Number.isSafeInteger(version)) throw new Error("The profile version is outside the API range.");
  return { ...row, version };
}

export async function patchProfile(database: PoolClient, patch: ProfilePatch): Promise<boolean> {
  const { rows } = await database.query<{ updated: boolean }>(
    "select app.patch_profile($1::bigint, $2::text, $3::text, $4::smallint) as updated",
    [patch.expected_version, patch.full_name ?? null, patch.time_zone ?? null, patch.daily_email_cap ?? null],
  );
  return rows[0]?.updated === true;
}
