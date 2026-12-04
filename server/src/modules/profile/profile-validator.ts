import { z } from "zod";
import { HttpError } from "../../http/errors.js";

const patchSchema = z.strictObject({
  expected_version: z.int().min(1),
  full_name: z.string().trim().min(1).max(120).optional(),
  time_zone: z.string().min(1).max(100).refine((zone) => {
    if (/^[+-]/.test(zone)) return false;
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }).optional(),
  daily_email_cap: z.int().min(0).max(100).optional(),
}).refine((value) =>
  value.full_name !== undefined || value.time_zone !== undefined || value.daily_email_cap !== undefined,
  { message: "Provide at least one profile field." },
);

export type ProfilePatch = z.infer<typeof patchSchema>;

export function parseProfilePatch(input: unknown): ProfilePatch {
  const parsed = patchSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const fields: Record<string, string[]> = Object.create(null);
  for (const issue of parsed.error.issues) {
    const field = issue.path.join(".") || "body";
    fields[field] ??= [];
    fields[field].push(field === "time_zone" ? "Use an IANA time zone."
      : field === "body" ? "Provide supported profile fields."
        : "Enter a valid value.");
  }
  throw new HttpError(422, "invalid_profile", "Check the profile fields and try again.", fields);
}
