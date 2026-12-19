import { createHash } from "node:crypto";
import { normalizePhrase } from "@ojt-job-hunter/domain";
import { z } from "zod";

export const registeredAdapter = z.string().regex(/^[a-z0-9_-]{1,50}$/);
export const platformKey = z.string().regex(/^[a-z0-9_-]{1,50}$/);
const nullableText = (max: number) => z.string().max(max).nullish();
const listingInput = z.object({
  listing_id: nullableText(255), listing_url: nullableText(4096), company: z.string().trim().min(1).max(255),
  title: z.string().trim().min(1).max(255), description: z.string().max(100_000),
  location: nullableText(255), work_mode: z.enum(["remote", "hybrid", "onsite"]).nullish(),
  recruiter_email: nullableText(254), portal_url: nullableText(4096), listing_is_apply_page: z.boolean().optional(),
  subject_template: nullableText(500), cover_letter_required: z.boolean().nullish(),
  recipient_excerpt: nullableText(2000), subject_excerpt: nullableText(2000), letter_excerpt: nullableText(2000),
  letter_format: z.enum(["pdf", "inline"]).nullish(), reference_number: nullableText(255),
  questions: z.array(z.object({ question: z.string().max(1_000), excerpt: z.string().max(2_000) })).max(50).optional(),
  requirements: z.array(z.object({ skill: z.string().min(1).max(120), excerpt: z.string().min(1).max(2_000) })).max(100).optional(),
  posted_at: z.iso.datetime({ offset: true }).nullish(), expires_at: z.iso.datetime({ offset: true }).nullish(),
  availability: z.enum(["open", "closed", "unknown"]).default("unknown"),
});

export interface SearchFilters {
  titles: string[];
  locations: string[];
  workModes: string[];
  requiredKeywords: string[];
  excludedKeywords: string[];
}

export interface DiscoveryAdapter {
  id: string;
  platform: string;
  budget?: { key: string; perMinute: number };
  catalogRevision?: string;
  usesBrowser?: boolean;
  fetchPage(filters: SearchFilters, cursor: string | null, signal?: AbortSignal, browser?: DiscoveryBrowserControl): Promise<DiscoveryPage>;
}

export type BoardDiagnostics = {
  stage: "browser" | "index_read" | "index_navigation" | "index_cards" | "index_identity" |
    "detail_read" | "detail_body" | "detail_navigation" | "complete";
  cards: number;
  details: number;
  skipped: number;
  http_status: number | null;
  barrier: string | null;
};
export type DiscoveryPage = { listings: unknown[]; nextCursor: string | null; diagnostics?: BoardDiagnostics; providerRetrySeconds?: number };
export type DiscoveryBrowserControl = {
  mode: "background" | "visible";
  attach: (focus: () => Promise<void>) => void;
};

function safeUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function normalizeDiscoveryBatch(platform: string, inputs: unknown[]) {
  const accepted = new Map<string, object>();
  let rejected = 0;
  let duplicates = 0;
  for (const raw of inputs) {
    const parsed = listingInput.safeParse(raw);
    if (!parsed.success) { rejected += 1; continue; }
    const data = parsed.data;
    const company = normalizePhrase(data.company);
    const role = normalizePhrase(data.title);
    const listingUrl = safeUrl(data.listing_url);
    const recruiter = z.email().safeParse(data.recruiter_email?.trim());
    const email = recruiter.success ? recruiter.data : null;
    const portal = safeUrl(data.portal_url) ?? (data.listing_is_apply_page ? listingUrl : null);
    const id = data.listing_id?.trim();
    if (!company || !role || (!id && !listingUrl)) { rejected += 1; continue; }
    const externalKey = id ? `id:${id}` : `url:${hash(listingUrl ?? "")}`;
    const source = {
      platform, external_key: externalKey, listing_url: listingUrl, company: data.company,
      title: data.title, description: data.description, company_normalized: company, role_normalized: role,
      location: data.location?.trim() || null, work_mode: data.work_mode ?? null,
      application_method: email ? "direct_email" : portal ? "external_portal" : null,
      recruiter_email: email, portal_url: portal, subject_template: data.subject_template ?? null,
      cover_letter_required: data.cover_letter_required ?? null,
      instructions: {
        recipient_excerpt: data.recipient_excerpt ?? null, subject_excerpt: data.subject_excerpt ?? null,
        letter_excerpt: data.letter_excerpt ?? null, letter_format: data.letter_format ?? null,
        reference_number: data.reference_number ?? null, questions: data.questions ?? [],
        requirements: data.requirements ?? [],
      },
      posted_at: data.posted_at ?? null, expires_at: data.expires_at ?? null, availability: data.availability,
    };
    if (accepted.has(externalKey)) duplicates += 1;
    else accepted.set(externalKey, { ...source, content_hash: hash(JSON.stringify(source)) });
  }
  return { observations: [...accepted.values()], duplicates, rejected };
}

export function normalizeListings(platform: string, inputs: unknown[]) {
  return normalizeDiscoveryBatch(platform, inputs).observations;
}

function hash(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}
