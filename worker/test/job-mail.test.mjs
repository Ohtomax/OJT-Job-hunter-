import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { directJobLink, jobAlertChannels } from "@ojt-job-hunter/server/source-catalog";
import { createApp } from "../../server/dist/http/app.js";
import { dbOptions, jobFixture } from "../../server/test/fixtures/job-search.mjs";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { createAlertIntakeWorker } from "../dist/handlers/alert-intake-job.js";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";
import { deliverJobMail, mailEnvelope } from "../dist/adapters/job-mail.js";
import { jobMailFragment } from "../dist/adapters/job-alert.js";

const [linkedin, jobstreet] = jobAlertChannels;
const linkedUrl = "https://www.linkedin.com/comm/jobs/view/123?tracking=removed";
const streetUrl = "https://ph.jobstreet.com/job/417?ref=removed";
const linkedCard = '<table><tr><td><a href="' + linkedUrl + '">React Developer</a><p class="company-name">Example</p></td></tr></table>';
const streetCard = '<div class="saved-search-job"><a class="listing-title" href="' + streetUrl + '">React Developer</a>'
  + '<span class="employer-name">Example</span><span class="listing-description">React contract. Required skills: React.</span>'
  + '<a class="apply-link" href="' + streetUrl + '">Apply</a></div>';
function message(channel, html = channel === linkedin ? linkedCard : streetCard) {
  return ["Received: from mail.example.test by mx.google.com with ESMTPS id 1; " + new Date().toUTCString(),
    "Authentication-Results: mx.google.com; dmarc=pass (p=REJECT) header.from=" + channel.sender.split("@")[1],
    "From: Jobs <" + channel.sender + ">", "To: private@example.test", "Message-ID: <example-123@example.test>",
    "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "", "<p>Private greeting</p>" + html,
    '<img src="https://example.test/pixel">', "<script>unrelated</script>"].join("\r\n");
}

test("mail rule binds trusted delivery, platform, direct links and permitted fields", async () => {
  for (const channel of jobAlertChannels) {
    const raw = message(channel);
    const result = await mailEnvelope(channel, Buffer.from(raw));
    assert.match(result.content, /Title: React Developer\nEmployer: Example/);
    assert.doesNotMatch(JSON.stringify(result), /private|removed|example\.test|pixel|unrelated|greeting|<a /i);
    for (const bad of [raw.replace("dmarc=pass", "dmarc=fail"), raw.replace("mx.google.com", "mx.example.test"),
      raw.replace("From: Jobs", "From: wrong@example.test\r\nFrom: Jobs"), raw.replace("header.from=", "header.from=other."),
      raw.replace(channel.sender, "fake@other.test"), raw.replace("Authentication-Results:", "Authentication-Results: forged\r\nAuthentication-Results:")]) {
      assert.equal(await mailEnvelope(channel, Buffer.from(bad)), null);
    }
    assert.equal(await mailEnvelope(channel, Buffer.from(raw), Date.now() + 86410000), null);
    const multipart = raw.split("Content-Type:")[0] + [
      'Content-Type: multipart/mixed; boundary="synthetic"', "", "--synthetic", "Content-Type: text/plain", "",
      "Saved search result", "--synthetic", "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="fixture.bin"', "", "ignored", "--synthetic--",
    ].join("\r\n");
    assert.equal(await mailEnvelope(channel, Buffer.from(multipart)), null);
  }
  for (const url of ["https://ph.jobstreet.com/job/1/apply", "https://www.linkedin.com/jobs/search/4",
    "https://www.linkedin.com/jobs/view/1/../2", "https://www.linkedin.com.evil.test/jobs/view/1", "http://ph.jobstreet.com/job/3"]) {
    assert.equal(directJobLink("linkedin", url) ?? directJobLink("jobstreet", url), undefined);
  }
  assert.equal(jobMailFragment("jobstreet", linkedCard, ""), "Incomplete job notification");
  assert.equal(jobMailFragment("linkedin", linkedCard.replace("Example","a@example.test"), ""), "Incomplete job notification");
  assert.throws(() => jobMailFragment("jobstreet", streetCard.repeat(101), ""));
});

test("Gmail digests preserve individual jobs across text and unusable HTML without joining neighboring cards", async () => {
  for (const [channel, url] of [[linkedin,linkedUrl], [jobstreet,streetUrl]]) {
    const next = url.replace(/\d+\?/, "999?");
    const text = ["Private greeting", "Title: React Developer", "Company: Example", "Listing: " + url,
      "Description: Part time remote. Required skills: React.", "Title: PHP Developer", "Employer: Another",
      "Listing: " + next, "Unsubscribe private@example.test"].join("\r\n");
    const fragment = jobMailFragment(channel.platform, channel === linkedin
      ? linkedCard.replace("Example","") : streetCard.replace(streetUrl,"https://example.test/track"), text);
    assert.match(fragment,/Title: React Developer\nEmployer: Example\nListing: https:.*\nDescription: Part time remote/);
    assert.match(fragment,/Title: PHP Developer\nEmployer: Another\nListing: https:.*\/999$/);
    assert.doesNotMatch(fragment,/greeting|unsubscribe|private|tracking|ref=|example\.test/i);
    assert.equal(jobMailFragment(channel.platform,"", "Title: React Developer\nEmployer: A\nListing: " +
      url + "\nListing: " + next), "Incomplete job notification");
    const multi = '<div class="' + (channel === linkedin ? "job-alert-card" : "saved-search-job") +
      '"><a class="job-title listing-title" href="' + url + '">Developer</a><a href="' + next +
      '">Other</a><p class="company-name employer-name">Another</p></div>';
    assert.equal(jobMailFragment(channel.platform,multi,""),"Incomplete job notification");
    assert.throws(() => jobMailFragment(channel.platform,"", "Title: Web Developer\n".repeat(101)));
  }
});

test("scoped producer, loopback controls, receipt replay and discovery-only qualification", dbOptions, async t => {
  const { pool, admin, owner, cv, rule } = await jobFixture(t);
  const cfg = { host: "127.0.0.1", database: process.env.OJT_JOB_AI_DB, port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const discovery = new pg.Pool({ ...cfg, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...cfg, user: "ojt_alert_intake_fixture" });
  const root = await mkdtemp(join(await realpath(tmpdir()), "ojt-job-rule-"));
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  const searches = [];
  let pauseDuringSearch = false;
  const plan = {
    connected: user => user === owner,
    generate: async (_, __, input) => {
      assert.deepEqual(input, { brief: "Remote development contracts", engagement: "contract" });
      return JSON.stringify({ titles: ["Developer"], requirements: [], exclusions: ["Senior"], modes: [], locations: [] });
    },
    search: async (_, instructions, input) => {
      searches.push(input);
      if (pauseDuringSearch) await admin.query("update app.discovery_sources set enabled=false where platform='linkedin'");
      return { text: "NO_MATCHES", items: [{ type: "web_search_call", status: "completed", action: { type: "search" } }] };
    },
  };
  server.on("request", createApp({ pool, webOrigin: origin, chatgptPlan: plan, rateStore: { retryAfter: async () => 0 },
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture", mailAlerts: true } }));
  t.after(async () => {
    server.close();
    await Promise.all([discovery.end(), intake.end(), rm(root, { recursive: true, force: true })]);
  });
  const sources = alertSources(true);
  await syncSourceCatalog(discovery, sources);
  const deliver = channel => deliverJobMail(root, port, channel.id, [Buffer.from(message(channel))]);
  assert.equal(await deliver(linkedin), false);
  await admin.query("update app.discovery_sources set enabled=true where not simulated");
  if (process.platform === "darwin") {
    const prepare = fileURLToPath(new URL("../../scripts/prepare-job-alerts.mjs", import.meta.url));
    await promisify(execFile)(process.execPath, [prepare], { env: { OJT_ALERT_INTAKE_PATH: root, OJT_PORT: String(port) } });
    const rules = (await readdir(root)).find(name => name.startsWith("rules-"));
    for (const channel of jobAlertChannels) {
      const path = join(root, rules, channel.id + ".scpt");
      assert.ok((await stat(path)).size);
      // Run only the pipe handler with synthetic data. Never invoke Mail.
      const script = await readFile(path + ".applescript", "utf8");
      const pipe = script.slice(script.indexOf("on deliver(mailSource)"));
      await promisify(execFile)("/usr/bin/osascript", ["-e", 'use framework "Foundation"\n' + pipe +
        "\nmy deliver(" + JSON.stringify(message(channel)) + ")"]);
    }
  } else {
    for (const channel of jobAlertChannels) assert.ok(await deliver(channel));
  }
  for (const channel of jobAlertChannels) {
    const folder = join(root, channel.id);
    const files = await readdir(folder);
    assert.equal(files.length, 1);
    assert.equal((await stat(join(folder, files[0]))).mode & 0o777, 0o600);
  }
  const consume = async () => {
    const worker = createAlertIntakeWorker(intake, root, sources);
    for (let i = 0; i < 4; i++) if (!await worker()) return;
    assert.fail("Unexpected extra deliveries");
  };
  await consume();
  for (const channel of jobAlertChannels) assert.ok(await deliver(channel));
  await consume();
  assert.equal((await admin.query("select * from app.discovery_runs")).rowCount, 2);
  const channels = await (await fetch(origin + "/api/v1/discovery/job-alerts")).json();
  assert.equal(channels.sources.length, 2);
  assert.deepEqual(channels.rules, jobAlertChannels.map(({id, name, sender}) => ({id, name, sender})));
  for (const row of channels.sources) {
    assert.ok(row.handoff_checked_at);
    assert.ok(row.last_delivery_at);
    assert.equal(row.next_check_at, null);
    assert.notEqual(row.coverage, "verified");
    assert.equal(row.operating_state, row.platform === "linkedin" ? "partial" : "receiving");
    assert.equal(row.discovered_count, row.platform === "linkedin" ? 0 : 1);
  }
  assert.deepEqual((await admin.query("select link from app.job_alert_previews")).rows,
    [{ link: "https://www.linkedin.com/jobs/view/123" }]);
  assert.deepEqual((await admin.query("select listing_url,application_method,recruiter_email from app.listing_sources")).rows,
    [{ listing_url: "https://ph.jobstreet.com/job/417", application_method: "external_portal", recruiter_email: null }]);
  assert.ok(await createQualificationWorker(discovery)());
  assert.equal((await admin.query("select * from app.applications")).rowCount, 0);
  assert.deepEqual((await admin.query("select status,reason,notice_at from app.discovery_job_matches")).rows,
    [{ status: "incomplete", reason: "missing_part_time", notice_at: null }]);
  async function request(path, body, expected = 200) {
    const response = await fetch(origin + "/api/v1/job-ai" + path, { method: body ? "POST" : "GET",
      headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }) }, body: body && JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data.error));
    return data;
  }
  const preview = () => request("/preview", { rule, cv, version: 1, brief: "Remote development contracts",
    consent: true, engagement: "contract" });
  const search = (preview, targets, expected) => request("", { preview: preview.id, targets, sharing: true,
    sending: false, evidence: [0], hourly: false, searches: 1, analyses: 1 }, expected);
  async function checked() {
    for (let attempt = 0; attempt < 30; attempt++) {
      await wait(100);
      const status = await request("");
      if (status.results.checked || status.failure) return status;
    }
    assert.fail("Search did not settle");
  }
  const first = await preview();
  assert.deepEqual(first.targets.map(item => item.platform).sort(), ["jobstreet", "linkedin"]);
  const ids = first.targets.map(item => item.id);
  await search(first, [owner], 422);
  await search(first, [ids[0], ids[0]], 422);
  await admin.query("update app.discovery_sources set enabled=false where platform='linkedin'");
  await search(first, ids, 409);
  assert.deepEqual(searches, []);
  await admin.query("update app.discovery_sources set enabled=true where platform='linkedin' and not simulated");
  await search(first, ids, 409);
  await search(await preview(), ids);
  const success = await checked();
  assert.equal(success.selectedAlerts, 2);
  assert.equal(searches.length, 1);
  assert.deepEqual(searches[0], { engagement: "contract", titles: ["Developer"], requirements: [], exclusions: ["Senior"],
    locations: [], modes: [], employers: [{ employer: "Example", title: "React Developer" }] });
  assert.ok(success.results.checked);
  await fetch(origin + "/api/v1/job-ai", { method: "DELETE", headers: { Origin: origin } });
  pauseDuringSearch = true;
  await search(await preview(), ids);
  const failed = await checked();
  assert.equal(failed.failure, "evidence_changed");
  assert.equal(failed.results.checked, null);
  assert.equal((await admin.query("select * from app.jobs where kind='dispatch'")).rowCount, 0);
  await admin.query("insert into app.automation_settings(user_id,discovery_paused) values($1,true) on conflict(user_id) do update set discovery_paused=true", [owner]);
  assert.equal(await deliver(jobstreet), false);
  await syncSourceCatalog(discovery, alertSources());
  assert.equal((await admin.query("select * from app.discovery_sources where enabled and not simulated")).rowCount, 0);
});
