import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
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
  }
  for (const url of ["https://ph.jobstreet.com/job/1/apply", "https://www.linkedin.com/jobs/search/4",
    "https://www.linkedin.com/jobs/view/1/../2", "https://www.linkedin.com.evil.test/jobs/view/1", "http://ph.jobstreet.com/job/3"]) {
    assert.equal(directJobLink("linkedin", url) ?? directJobLink("jobstreet", url), undefined);
  }
  assert.equal(jobMailFragment("jobstreet", linkedCard, ""), "Incomplete job notification");
  assert.equal(jobMailFragment("linkedin", linkedCard.replace("Example","a@example.test"), ""), "Incomplete job notification");
  assert.throws(() => jobMailFragment("jobstreet", streetCard.repeat(101), ""));
});

test("scoped producer, loopback controls, receipt replay and portal-only qualification", dbOptions, async t => {
  const { pool, admin, owner } = await jobFixture(t);
  const cfg = { host: "127.0.0.1", database: process.env.OJT_JOB_AI_DB, port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const discovery = new pg.Pool({ ...cfg, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...cfg, user: "ojt_alert_intake_fixture" });
  const root = await mkdtemp(join(await realpath(tmpdir()), "ojt-job-rule-"));
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  server.on("request", createApp({ pool, webOrigin: origin, rateStore: { retryAfter: async () => 0 },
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
  assert.deepEqual((await admin.query("select link from app.job_alert_previews")).rows,
    [{ link: "https://www.linkedin.com/jobs/view/123" }]);
  assert.deepEqual((await admin.query("select listing_url,application_method,recruiter_email from app.listing_sources")).rows,
    [{ listing_url: "https://ph.jobstreet.com/job/417", application_method: "external_portal", recruiter_email: null }]);
  assert.ok(await createQualificationWorker(discovery)());
  assert.equal((await admin.query("select * from app.applications")).rowCount, 1);
  assert.equal((await admin.query("select * from app.jobs where kind='dispatch'")).rowCount, 0);
  await admin.query("insert into app.automation_settings(user_id,discovery_paused) values($1,true) on conflict(user_id) do update set discovery_paused=true", [owner]);
  assert.equal(await deliver(jobstreet), false);
  await syncSourceCatalog(discovery, alertSources());
  assert.equal((await admin.query("select * from app.discovery_sources where enabled and not simulated")).rowCount, 0);
});
