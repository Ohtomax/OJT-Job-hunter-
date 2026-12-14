import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSourceCatalog, sourceBlockReason } from "../dist/integrations/source-catalog.js";

const input = JSON.parse(readFileSync(new URL("./fixtures/source-catalog.json", import.meta.url), "utf8"));
const now = new Date("2026-12-15T00:00:00Z");
const live = {
  ...input[0],
  id: "employer_board",
  simulated: false,
  reviewed_at: "2026-12-14T00:00:00Z",
  expires_at: "2026-12-16T00:00:00Z",
  targets: [{ origin: "https://boards.example.com", path: "/api/jobs" }],
  links: [{ origin: "https://careers.example.com", path_prefix: "/jobs" }],
};

test("the catalog validates representative board, static, dynamic and alert fixtures", () => {
  const entries = parseSourceCatalog(input);
  assert.deepEqual(entries.map(source => source.method), ["api", "html", "browser", "alert"]);
  assert.ok(entries.every(source => source.simulated));
  assert.deepEqual(entries[3].targets, []);
});

test("catalog policy rejects ID collisions, incompatible methods, invalid routes, and incomplete rights", () => {
  for (const entries of [
    [live, live],
    [{ ...live, module: "facebook" }],
    [{ ...live, method: "alert" }],
    [{ ...live, retention_days: undefined }],
    [{ ...live, retention_days: 0 }],
    [{ ...live, permitted_fields: ["profile"] }],
    [{ ...live, permission_reference: "" }],
    [{ ...live, expires_at: "2026-12-01T00:00:00Z" }],
    [{ ...live, targets: [{ origin: "http://boards.example.com", path: "/api/jobs" }] }],
    [{ ...live, targets: [{ origin: "https://127.0.0.1", path: "/api/jobs" }] }],
    [{ ...live, targets: [{ origin: "https://boards.example.com:444", path: "/api/jobs" }] }],
    [{ ...live, targets: [{ origin: "https://boards.example.com", path: "/api/../jobs" }] }],
    [{ ...live, targets: [{ origin: "https://boards.example.com", path: "/" }] }],
    [{ ...live, links: [{ origin: "https://localhost", path_prefix: "/jobs" }] }],
    [{ ...live, links: [{ origin: "https://careers.example.com", path_prefix: "/jobs/%2e%2e" }] }],
    [{ ...input[0], simulated: false }],
  ]) {
    assert.throws(() => parseSourceCatalog(entries));
  }
  assert.throws(() => parseSourceCatalog([live], [live.id]));
});

test("activation requires enablement and current rights and honors clean startup and restore", () => {
  const [source] = parseSourceCatalog([live]);
  assert.equal(sourceBlockReason(source, { enabled: false, restoreHold: false }, now), "disabled");
  assert.equal(sourceBlockReason(source, { enabled: true, restoreHold: true }, now), "restore_hold");
  assert.equal(sourceBlockReason(source, { enabled: true, restoreHold: false }, new Date(live.expires_at)),
    "source_authorization_expired");
  assert.equal(sourceBlockReason(source, { enabled: true, restoreHold: false }, new Date("2026-12-13T00:00:00Z")),
    "source_review_pending");
  assert.equal(sourceBlockReason(source, { enabled: true, restoreHold: false }, now), null);
});
