import { createLeverAdapter } from "./lever.js";
import { createGreenhouseAdapter } from "./greenhouse.js";
import { createStaticCareersAdapter } from "./static-careers.js";
import { browserFixturePolicy, createBrowserFixtureAdapter } from "./browser-fixture.js";
import { createJobSearchAdapter, jobSearchCatalog } from "./job-search-pages.js";
import { registerSources } from "./source-registry.js";

const employerCatalog = [
  {
    id: "lever_lingaro_html", module: "jobs", platform: "lever", name: "Lingaro Group",
    scope: "Employer board with Philippine and international positions", method: "html", simulated: false,
    parser_version: "lever_html_v1", territory: "Global",
    permission_reference: "https://github.com/lever/postings-api#public-postings-api",
    reviewed_at: "2026-12-15T00:00:00+08:00",
    permitted_fields: ["identity", "title", "description", "location", "link", "availability"],
    retention_days: 90, requests_per_minute: 3,
    targets: [{ origin: "https://jobs.lever.co", path: "/lingarogroup" }],
    links: [{ origin: "https://jobs.lever.co", path_prefix: "/lingarogroup" }],
  },
  {
    id: "lever_coins", module: "jobs", platform: "lever", name: "Coins.ph", scope: "Employer board, Philippines",
    method: "api", simulated: false, parser_version: "lever_v1", territory: "PH",
    permission_reference: "https://github.com/lever/postings-api#public-postings-api",
    reviewed_at: "2026-12-15T00:00:00+08:00",
    permitted_fields: ["identity", "title", "description", "location", "work_mode", "link", "availability"],
    retention_days: 90, requests_per_minute: 3,
    targets: [{ origin: "https://api.lever.co", path: "/v0/postings/coins" }],
    links: [{ origin: "https://jobs.lever.co", path_prefix: "/coins" }],
  },
  {
    id: "greenhouse_cteph", module: "jobs", platform: "greenhouse", name: "Career Team Enterprises",
    scope: "Employer board, Philippines", method: "api", simulated: false,
    parser_version: "greenhouse_v1", territory: "Global",
    permission_reference: "https://docs.greenhouse.io/job-board.html#list-jobs",
    reviewed_at: "2026-12-15T00:00:00+08:00",
    permitted_fields: ["identity", "title", "description", "location", "dates", "link", "availability"],
    retention_days: 90, requests_per_minute: 3,
    targets: [{ origin: "https://boards-api.greenhouse.io", path: "/v1/boards/cteph/jobs" }],
    links: [
      { origin: "https://job-boards.greenhouse.io", path_prefix: "/cteph/jobs" },
      { origin: "https://boards.greenhouse.io", path_prefix: "/cteph/jobs" },
    ],
  },
];

export function employerSources(reservedIds: Iterable<string> = []) {
  return registerSources([...employerCatalog, ...jobSearchCatalog, browserFixturePolicy], policy => {
    if (policy.simulated) return createBrowserFixtureAdapter(policy);
    if (policy.method === "browser") return createJobSearchAdapter(policy);
    if (policy.method === "html") return createStaticCareersAdapter(policy);
    return policy.platform === "lever" ? createLeverAdapter(policy) : createGreenhouseAdapter(policy);
  }, reservedIds);
}
