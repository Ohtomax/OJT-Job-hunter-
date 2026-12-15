import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createClient } from "redis";
import { createRedisRateStore } from "@ojt-job-hunter/server/redis-rate-store";
import { createApp } from "../../server/dist/http/app.js";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { fingerprintAlert } from "../dist/adapters/alert-spool.js";
import { syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { createAlertIntakeWorker } from "../dist/handlers/alert-intake-job.js";
import { createLeadEvaluationWorker } from "../dist/handlers/lead-evaluation-job.js";

function p95(samples) {
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
}

test("dashboard meets local latency budgets over 10,000 applications and 10,000 leads", {
  skip: !process.env.OJT_BENCH_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT || !process.env.OJT_FIXTURE_REDIS_PORT,
  timeout: 120_000,
}, async t => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: process.env.OJT_BENCH_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const evaluation = new pg.Pool({ ...config, user: "ojt_lead_evaluation_fixture" });
  const redis = createClient({ url: `redis://127.0.0.1:${Number(process.env.OJT_FIXTURE_REDIS_PORT)}`, disableOfflineQueue: true });
  const spool = await mkdtemp(join(await realpath(tmpdir()), "ojt-dashboard-qa-"));
  const listener = createServer().listen(0, "127.0.0.1");
  t.after(async () => {
    if (redis.isOpen) redis.destroy();
    await Promise.all([admin.end(), pool.end(), discovery.end(), intake.end(), evaluation.end(),
      rm(spool, { recursive: true, force: true }), new Promise(resolve => listener.close(resolve))]);
  });
  await Promise.all([redis.connect(), once(listener, "listening")]);
  const origin = `http://127.0.0.1:${listener.address().port}`;
  const owner = randomUUID(), rule = randomUUID(), cv = randomUUID();
  const hash = Buffer.alloc(32, 42);
  const source = alertSources().find(entry => entry.policy.module === "freelancer");
  const { policy } = source;
  await admin.query("insert into app.profiles(user_id,time_zone) values($1,'Asia/Manila')", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)", [owner]);
  await syncSourceCatalog(discovery, [source]);
  const { rows: [{ id: sourceId }] } = await admin.query("update app.discovery_sources set enabled=true where user_id=$1 returning id", [owner]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Benchmark',array['Intern'],$3)",
    [owner, rule, hash]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'cv.pdf','application/pdf',
    concat($1,'/cv/',$2,'/original.pdf'),1,$3,$3,'ready','Fixture','{}','fixture')`, [owner, cv, hash]);
  await admin.query(`with roles as (
      insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      select $1,'benchmark lab','role '||g,'Benchmark Lab','Role '||g,now(),now() from generate_series(1,10000) g returning *
    ), sources as (
      insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,description,
        application_method,portal_url,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      select user_id,id,'fixture','fixture_linkedin',id::text,company,title,'Fixture','external_portal',
        'https://jobs.example.test/apply','{}',$4,now(),now(),'open' from roles returning id,opportunity_id
    ) insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,cv_version_id,
      selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      select r.user_id,r.id,r.company_normalized,r.role_normalized,$2,1,$3,s.id,'{}','{}','{}','fixture',80,'portal_ready'
      from roles r join sources s on s.opportunity_id=r.id`, [owner, rule, cv, hash]);
  await admin.query(`with leads as (
      insert into app.leads(user_id,module,identity_key,title,decision,first_matched_at,purge_at)
      select $1,'freelancer',encode(sha256(g::text::bytea),'hex'),'Existing lead '||g,'matched',now(),now()+interval '30 days'
      from generate_series(1,10000) g returning id,user_id,identity_key
    ) insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at)
      select user_id,'freelancer',id,$2,identity_key,'https://freelancer.example.test/projects/web-design/existing-'||id,
        identity_key,identity_key,now() from leads`, [owner, sourceId]);
  await admin.query("analyze app.applications; analyze app.opportunities; analyze app.listing_sources; analyze app.leads; analyze app.lead_origins");
  listener.on("request", createApp({ pool, webOrigin: origin, rateStore: createRedisRateStore(redis),
    local: { workspaceId: owner, frontend: fileURLToPath(new URL("../../client/dist", import.meta.url)),
      ready: async () => { await redis.ping(); }, gmailMode: "fixture" } }));

  async function dashboard() {
    const result = await fetch(`${origin}/api/v1/dashboard`, { signal: AbortSignal.timeout(6_000) });
    const data = await result.json();
    assert.equal(result.status, 200, JSON.stringify(data.error));
    return data;
  }
  const warm = await dashboard();
  assert.equal(warm.counts.jobs.simulated.matched, 10_000);
  assert.equal(warm.counts.freelancer.simulated.matched, 10_000);
  assert.equal(warm.items.length, 30);
  assert.ok(warm.next_cursor);
  const reads = [];
  for (let burst = 0; burst < 20; burst++) {
    await Promise.all(Array.from({ length: 4 }, async () => {
      const start = performance.now();
      await dashboard();
      reads.push(performance.now() - start);
    }));
  }
  t.diagnostic(`First dashboard page p95 ${p95(reads).toFixed(1)} ms (${reads.length} loopback HTTP reads, four concurrent)`);
  assert.ok(p95(reads) <= 1_000);

  const folder = join(spool, policy.id);
  await mkdir(folder, { mode: 0o700 });
  const freshness = [];
  const match = createLeadEvaluationWorker(evaluation);
  for (let i = 0; i < 20; i++) {
    const key = fingerprintAlert(policy.id, String(i));
    const title = `Build a website · benchmark ${i}`;
    const temporary = join(folder, key + ".tmp");
    await writeFile(temporary, JSON.stringify({
      version: 1, source: policy.id, delivery_id: String(i), received_at: new Date().toISOString(),
      provenance: { rule: policy.alert_channel.rule, authenticated_sender: policy.alert_channel.sender, template: policy.alert_channel.template },
      content: `Title: ${title}\nDescription: Build an online booking website for our clinic.\nLink: https://freelancer.example.test/projects/web-design/benchmark-${50000 + i}\nBudget: USD 500–1,200 fixed price`,
      format: "text",
    }), { mode: 0o600, flag: "wx" });
    await rename(temporary, join(folder, key + ".json"));
    assert.equal(await createAlertIntakeWorker(intake, spool, [source])(), true);
    const committed = performance.now();
    assert.equal(await match(), true);
    const current = await dashboard();
    freshness.push(performance.now() - committed);
    assert.equal(current.counts.freelancer.simulated.matched, 10_001 + i);
    assert.ok(current.items.some(card => card.title === title && card.module === "freelancer" && card.simulated));
  }
  t.diagnostic(`Committed receipt to digest p95 ${p95(freshness).toFixed(1)} ms (${freshness.length} synthetic deliveries, worker run before API poll)`);
  assert.ok(p95(freshness) <= 300_000);
  const { rows: [{ size }] } = await admin.query("select count(*)::int size from app.jobs where user_id=$1 and kind='dispatch'", [owner]);
  assert.equal(size, 0);
});
