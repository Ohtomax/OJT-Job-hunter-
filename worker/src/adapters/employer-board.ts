import { convert } from "html-to-text";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { createSourceReader } from "./source-http.js";

export const boardPageSize = 100;
export type SourceReader = ReturnType<typeof createSourceReader>;

export function boardUrl(policy: SourcePolicy) {
  const [target] = policy.targets;
  if (policy.method !== "api" || policy.requests_per_minute === undefined || policy.targets.length !== 1) {
    throw new Error("An employer API requires an exact target and a request budget.");
  }
  return new URL(target.path, target.origin);
}

export function boardBudget(url: URL, policy: SourcePolicy) {
  return { key: url.hostname, perMinute: policy.requests_per_minute! };
}

export function postingLink(policy: SourcePolicy, input: string): string | undefined {
  if (input.length > 4096) return undefined;
  try {
    const url = new URL(input);
    if (url.username || url.password || url.pathname.includes("%") || !policy.links.some(link =>
      link.origin === url.origin && url.pathname.startsWith(`${link.path_prefix}/`))) return undefined;
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

export function descriptionText(html: string) {
  return convert(html, { wordwrap: false, limits: { maxInputLength: 100_000 },
    selectors: [{ selector: "img", format: "skip" }, { selector: "a", options: { ignoreHref: true } }] });
}

export function parseBoardJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new DiscoveryFeedError("invalid_feed", null);
  }
}
