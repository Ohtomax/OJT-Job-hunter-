import { isIP } from "node:net";
import { z } from "zod";

const sourceKey = z.string().regex(/^[a-z0-9_-]{1,50}$/);
export const jobSearchPages = [
  { id: "linkedin_web_ph", platform: "linkedin", name: "LinkedIn", prefix: "/jobs/view",
    index: "https://www.linkedin.com/jobs/search/?keywords=Web%20Developer&location=Philippines&f_JT=P" },
  { id: "jobstreet_web_ph", platform: "jobstreet", name: "JobStreet PH", prefix: "/job",
    index: "https://ph.jobstreet.com/web-developer-jobs/in-Philippines/part-time" },
] as const;
export const jobAlertChannels = [
  { id: "linkedin_mail_ph", platform: "linkedin", name: "LinkedIn", sender: "jobalerts-noreply@linkedin.com",
    origin: "https://www.linkedin.com", prefix: "/jobs/view" },
  { id: "jobstreet_mail_ph", platform: "jobstreet", name: "JobStreet PH", sender: "jobmail@s.jobstreet.com.ph",
    origin: "https://ph.jobstreet.com", prefix: "/job" },
] as const;

export function directJobLink(platform: string, value: string) {
  if (value.length > 4096) return;
  const path = value.split(/[?#]/, 1)[0];
  if (platform === "linkedin") {
    const id = /^https:\/\/(?:www\.|ph\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[\w-]{1,250}-)?([1-9]\d{0,18})\/?$/i.exec(path)?.[1];
    if (id) return "https://www.linkedin.com/jobs/view/" + id;
  }
  if (platform === "jobstreet") {
    const id = /^https:\/\/ph\.jobstreet\.com\/job\/([1-9]\d{0,18})\/?$/i.exec(path)?.[1];
    if (id) return "https://ph.jobstreet.com/job/" + id;
  }
}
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
const target = z.strictObject({ origin, path: sourcePath.or(z.string().max(512).regex(/^\/(?:jobs\/web-development|groups\/[a-z0-9._-]+)\/$/))
  .or(z.literal(new URL(jobSearchPages[0].index).pathname)) });
const link = z.strictObject({ origin, path_prefix: sourcePath });
export const freelancerIndex = "https://www.freelancer.com/jobs/web-development/";
export function facebookGroupRoot(input: string) {
  const slug = /^https:\/\/(?:www\.)?facebook\.com\/groups\/([a-z0-9][a-z0-9._-]{0,79})\/?$/i.exec(input)?.[1]?.toLowerCase();
  if (!slug || slug.includes("..") || ["feed", "discover", "create", "joins", "search", "groups", "notifications"].includes(slug)) return null;
  return "https://www.facebook.com/groups/" + slug + "/";
}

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
  const leadPage = entry.module !== "jobs" && networkRead;
  const search = jobSearchPages.find(page => page.id === entry.id);
  if (search || entry.targets.some(t => t.path === "/jobs/search/") ||
      (entry.method === "browser" && entry.module === "jobs" && !entry.simulated)) {
    const url = search && new URL(search.index);
    if (!search || !url || entry.platform !== search.platform || entry.module !== "jobs" || entry.simulated
        || entry.method !== "browser" || entry.targets.length !== 1 || entry.targets[0].origin !== url.origin
        || entry.targets[0].path !== url.pathname || entry.links.length !== 1 || entry.links[0].origin !== url.origin
        || entry.links[0].path_prefix !== search.prefix || entry.requests_per_minute !== 9) {
      issue("targets", "Use a registered Philippine job search and its direct posting links.");
    }
  }
  if (leadPage) {
    const [target] = entry.targets;
    const root = target && target.origin + target.path;
    const approved = entry.module === "freelancer" ? root === freelancerIndex : root && facebookGroupRoot(root) === root;
    const prefixes = entry.module === "freelancer" ? ["/projects"] : [target?.path + "posts", target?.path + "permalink"];
    if (!approved || entry.method !== "browser" || entry.platform !== entry.module || entry.simulated
        || entry.targets.length !== 1 || entry.requests_per_minute !== 1 || entry.retention_days > 7
        || entry.links.some(link => link.origin !== target.origin || !prefixes.includes(link.path_prefix))) {
      issue("targets", "Use one approved project category or group and its direct links.");
    }
  }
  if ((entry.method === "alert") !== (entry.alert_channel !== undefined)) {
    issue("alert_channel", "Alerts require a registered local rule, sender and template.");
  }
  const group = entry.alert_channel?.group;
  if (entry.module === "facebook" && !leadPage) {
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
