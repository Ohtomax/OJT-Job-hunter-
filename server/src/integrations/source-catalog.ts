import { isIP } from "node:net";
import { z } from "zod";

const sourceKey = z.string().regex(/^[a-z0-9_-]{1,50}$/);
const label = z.string().trim().min(1).max(240);
const method = z.enum(["api", "html", "browser", "alert", "licensed", "fixture"]);
const field = z.enum([
  "identity", "title", "description", "location", "work_mode", "skills",
  "dates", "availability", "link", "application_instructions", "budget", "contact_instructions",
]);

function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && url.hostname.includes(".")
      && !url.hostname.endsWith(".") && !url.port && !isIP(url.hostname)
      && !url.hostname.endsWith(".localhost") && !url.hostname.endsWith(".local")
      && !url.hostname.endsWith(".internal");
  } catch {
    return false;
  }
}

const origin = z.string().max(255).refine(isHttpsOrigin);
const sourcePath = z.string().max(512).regex(/^\/(?:[\w.-]+\/)*[\w.-]+$/)
  .refine(path => !path.split("/").some(segment => segment === "." || segment === ".."));
const target = z.strictObject({ origin, path: sourcePath });
const link = z.strictObject({ origin, path_prefix: sourcePath });
const source = z.strictObject({
  id: sourceKey,
  module: z.enum(["jobs", "freelancer", "facebook"]),
  platform: sourceKey,
  name: label,
  scope: label,
  method,
  simulated: z.boolean(),
  parser_version: sourceKey,
  territory: label,
  permission_reference: z.string().trim().min(1).max(500),
  reviewed_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }).optional(),
  permitted_fields: z.array(field).min(1).max(field.options.length),
  retention_days: z.int().min(1).max(3650),
  requests_per_minute: z.int().min(1).max(600).optional(),
  targets: z.array(target).max(50),
  links: z.array(link).min(1).max(50),
  alert_channel: z.strictObject({
    rule: sourceKey,
    sender: z.email().max(254).transform(value => value.toLowerCase()),
    template: sourceKey,
    group: z.string().regex(/^\d{1,24}$/).optional(),
  }).optional(),
}).superRefine((entry, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  const networkRead = entry.method !== "alert" && entry.method !== "fixture";
  if (networkRead !== (entry.targets.length > 0) || networkRead !== (entry.requests_per_minute !== undefined)) {
    issue("method", "Network sources require approved targets and a request budget.");
  }
  if (entry.module !== "jobs" && entry.method !== "alert" && entry.method !== "fixture") {
    issue("method", "Client and project sources require a notification or fixture.");
  }
  if ((entry.method === "alert") !== (entry.alert_channel !== undefined)) {
    issue("alert_channel", "Alerts require a registered local rule, sender and template.");
  }
  const group = entry.alert_channel?.group;
  if (entry.module === "facebook") {
    if (!group || entry.method !== "alert" || entry.links.some(link =>
      ![`/groups/${group}/posts`, `/groups/${group}/permalink`].includes(link.path_prefix))) {
      issue("alert_channel", "Facebook previews must be scoped to one group's post links.");
    }
  } else if (group) issue("alert_channel", "Group bindings apply to Facebook group alerts only.");
  if (entry.method === "fixture" && !entry.simulated) issue("simulated", "Fixtures must be simulated.");
  if ([...entry.targets, ...entry.links].some(({ origin }) => origin.endsWith(".test") !== entry.simulated)) {
    issue("targets", "Simulated sources must use test domains. Live sources must use public domains.");
  }
  if (entry.expires_at && Date.parse(entry.expires_at) <= Date.parse(entry.reviewed_at)) {
    issue("expires_at", "The permission must expire after review.");
  }
  if (new Set(entry.permitted_fields).size !== entry.permitted_fields.length) {
    issue("permitted_fields", "Allowed fields must be unique.");
  }
  if (!entry.permitted_fields.includes("identity") || !entry.permitted_fields.includes("link")) {
    issue("permitted_fields", "A source must supply identity and attribution.");
  }
});

export type SourcePolicy = z.infer<typeof source>;

export function parseSourceCatalog(input: unknown, reservedIds: Iterable<string> = []): SourcePolicy[] {
  const entries = z.array(source).parse(input);
  const ids = new Set(reservedIds);
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error("Duplicate discovery source ID.");
    ids.add(entry.id);
  }
  return entries;
}

export function sourceBlockReason(
  source: SourcePolicy,
  settings: { enabled: boolean; restoreHold: boolean },
  now = new Date(),
): "restore_hold" | "disabled" | "source_review_pending" | "source_authorization_expired" | null {
  if (settings.restoreHold) return "restore_hold";
  if (!settings.enabled) return "disabled";
  if (Date.parse(source.reviewed_at) > now.getTime()) return "source_review_pending";
  if (source.expires_at && Date.parse(source.expires_at) <= now.getTime()) return "source_authorization_expired";
  return null;
}
