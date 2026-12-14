import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { portalFixture } from "@ojt-job-hunter/domain";
import type { DiscoveryAdapter } from "./discovery-feed.js";
import { renderCareerPage } from "./browser-discovery.js";
import { openMacBrowser } from "./mac-browser.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

const sample = `<div class="postings-wrapper"></div><script src="/assets/jobs.js"></script>`;
const listing = `<div class="posting"><a class="posting-title" href="${portalFixture.url}">
  <h5>Frontend Intern</h5></a><span class="posting-category location">Manila</span>
  <div class="posting-description">Required skills: React and TypeScript.</div></div>`;
const script = `document.querySelector(".postings-wrapper").innerHTML = ${JSON.stringify(listing)};`;

export const browserFixturePolicy = {
  id: portalFixture.adapter, module: "jobs", platform: "fixture", name: "Browser test board",
  scope: "Simulated developer listing", method: "browser", simulated: true, parser_version: "browser_fixture_v1",
  territory: "PH", permission_reference: "Bundled local fixture", reviewed_at: "2026-12-15T00:00:00+08:00",
  permitted_fields: ["identity", "title", "description", "location", "link"],
  retention_days: 7, requests_per_minute: 5,
  targets: [
    { origin: "https://rendered.example.test", path: "/roles" },
    { origin: "https://rendered.example.test", path: "/assets/jobs.js" },
  ],
  links: [{ origin: "https://rendered.example.test", path_prefix: "/jobs" }],
};

export function createBrowserFixtureAdapter(policy: SourcePolicy): DiscoveryAdapter {
  if (!policy.simulated || policy.id !== browserFixturePolicy.id) throw new Error("Invalid browser fixture.");
  return {
    id: policy.id, platform: policy.platform, usesBrowser: true,
    async fetchPage(_filters, cursor, signal, browser) {
      if (cursor !== null) throw new DiscoveryFeedError("invalid_feed_cursor", null);
      if (!browser) throw new DiscoveryFeedError("browser_control_unavailable", null);
      const listings = await renderCareerPage(policy, {
        mode: browser.mode, onWindow: browser.attach, signal,
        launch: mode => openMacBrowser(mode, process.env.OJT_DISCOVERY_BROWSER_PATH || undefined),
        read: async (_targets, url) => url.pathname === "/roles" ? sample : script,
      });
      return { listings: listings.map(listing => listing?.listing_url === portalFixture.url ? {
        ...listing, questions: [{ question: portalFixture.question, excerpt: portalFixture.question }],
      } : listing), nextCursor: null };
    },
  };
}
