import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createClient } from "redis";
import { createApp } from "../../server/dist/http/app.js";
import { createRedisRateStore } from "../../server/dist/integrations/redis-rate-store.js";
import { createFixtureFeeds } from "../../worker/dist/adapters/fixture-feeds.js";
import { createFixtureGmail } from "../../worker/dist/adapters/gmail-send.js";
import { fixtureTailoring } from "../../worker/dist/handlers/application-packet.js";
import { createCvParseJob } from "../../worker/dist/handlers/cv-parse-job.js";
import { createDiscoveryWorker } from "../../worker/dist/handlers/discovery-job.js";
import { createDispatchWorker } from "../../worker/dist/handlers/dispatch-job.js";
import { createDocumentCheckJob } from "../../worker/dist/handlers/document-check-job.js";
import { createQualificationWorker } from "../../worker/dist/handlers/qualification-job.js";
import { fixtureReply } from "../../worker/dist/handlers/reply-evidence.js";
import { createReplyWorker } from "../../worker/dist/handlers/reply-extraction-job.js";
import { createTailoringWorker } from "../../worker/dist/handlers/tailoring-job.js";
import { createThreadPollWorker } from "../../worker/dist/handlers/thread-poll-job.js";
import { provisionWorkspace } from "../local-bootstrap.mjs";

export async function startLocalFixture() {
  const database = process.env.OJT_LOCAL_FIXTURE_DB;
  assert.match(database ?? "", /^qa_[a-z0-9_]+$/);
  assert.ok(Number(process.env.OJT_FIXTURE_PG_PORT) > 0 && Number(process.env.OJT_FIXTURE_REDIS_PORT) > 0);
  const scanner = process.env.OJT_FIXTURE_CLAM_CONTAINER;
  assert.match(scanner ?? "", /^ojt-qa-[a-z0-9-]+$/);
  const pools = [];
  function pool(user) {
    const db = new pg.Pool({ host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database, user });
    pools.push(db);
    return db;
  }
  const admin = pool("ojt_fixture");
  const api = pool("ojt_api_fixture");
  const redis = createClient({ url: `redis://127.0.0.1:${process.env.OJT_FIXTURE_REDIS_PORT}`, disableOfflineQueue: true });
  const server = createServer();
  const stop = new AbortController();
  let loop = Promise.resolve();
  async function close() {
    stop.abort();
    try {
      await loop;
    } finally {
      if (redis.isOpen) redis.destroy();
      await Promise.all(pools.map(db => db.end()).concat(new Promise(resolve => server.close(resolve))));
    }
  }
  async function provision() {
    const client = await admin.connect();
    try {
      await client.query("begin");
      const owner = await provisionWorkspace(client);
      await client.query("commit");
      return owner;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally { client.release(); }
  }

  try {
    const [workspaceId, duplicate] = await Promise.all([provision(), provision()]);
    assert.equal(workspaceId, duplicate);
    const apiActor = randomUUID(), workerActor = randomUUID();
    await admin.query("insert into auth.users(id) values($1),($2)", [apiActor, workerActor]);
    await admin.query(`insert into app.gmail_connections
      (user_id,google_subject,mailbox_email,state,scopes,connected_at,token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version)
      values($1,'disposable-fixture','candidate@workspace.test','connected',
      array['https://www.googleapis.com/auth/gmail.send','https://www.googleapis.com/auth/gmail.readonly'],now(),
      decode('01','hex'),decode('01','hex'),'fixture',decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),1)`, [workspaceId]);
    server.listen(0, "127.0.0.1");
    await Promise.all([once(server, "listening"), redis.connect()]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const files = new Map(), served = new Map();
    async function permitted(actor, key, verb) {
      const result = await admin.query(`select 1 from app.storage_grants g
        left join app.jobs j on (j.user_id,j.id)=(g.user_id,g.job_id)
        where g.service_auth_uid=$1 and g.object_key=$2 and g.operation=$3 and g.expires_at>now()
        and (g.job_id is null or (j.state='running' and j.lease_token=g.lease_token and j.lease_until>now()))`, [actor, key, verb]);
      assert.equal(Boolean(result.rowCount), true, `Expected a scoped Storage grant for ${verb}`);
    }
    const storage = id => async () => ({
      id,
      async upload(key, bytes) {
        await permitted(id, key, "create");
        assert.ok(!files.has(key));
        files.set(key, Buffer.from(bytes));
      },
      async download(key, size) {
        await permitted(id, key, "read");
        const bytes = files.get(key);
        assert.ok(bytes && bytes.length <= size);
        return Buffer.from(bytes);
      },
      async remove(key) { await permitted(id, key, "delete"); files.delete(key); },
      async signDownload(key, seconds) {
        await permitted(id, key, "read");
        const path = "/fixture-storage/object/sign/" + key.split("/").map(encodeURIComponent).join("/");
        served.set(path, { key, until: Date.now() + seconds * 1_000 });
        return origin + path;
      },
    });
    async function scan(bytes) {
      const child = spawn("docker", ["exec", "-i", scanner, "clamdscan", "--no-summary", "--stdout", "-"], {
        stdio: ["pipe", "ignore", "ignore"], signal: AbortSignal.timeout(40_000),
      });
      child.stdin.on("error", () => {});
      child.stdin.end(bytes);
      const [code] = await once(child, "exit");
      if (code === 0) return "clean";
      if (code === 1) return "infected";
      throw new Error("Disposable scanner returned an error.");
    }
    const discoveryRole = pool("ojt_discovery_worker_fixture");
    const discovery = createDiscoveryWorker(discoveryRole, createFixtureFeeds(true));
    const work = [
      createCvParseJob(pool("ojt_cv_worker_fixture"), storage(workerActor), scan),
      createDocumentCheckJob(pool("ojt_document_check_fixture"), storage(workerActor), scan),
      discovery.runOne, createQualificationWorker(discoveryRole),
      createTailoringWorker(pool("ojt_tailoring_worker_fixture"), storage(workerActor), fixtureTailoring),
      createDispatchWorker(pool("ojt_dispatch_fixture"), {
        storage: storage(workerActor), allows: recipient => recipient.endsWith(".test"), ...createFixtureGmail(),
        acceptsMailbox: sender => sender === "candidate@workspace.test",
      }),
      createThreadPollWorker(pool("ojt_mail_poll_fixture"), { syntheticReply: true, read: async () => [] }),
      createReplyWorker(pool("ojt_reply_fixture"), fixtureReply),
    ];
    const app = createApp({ pool: api, webOrigin: origin, cvStorage: storage(apiActor), rateStore: createRedisRateStore(redis),
      local: { workspaceId, frontend: fileURLToPath(new URL("../../client/dist", import.meta.url)),
        ready: async () => { await redis.ping(); }, gmailMode: "fixture" } });
    server.on("request", (request, response) => {
      const file = request.method === "GET" && served.get(request.url);
      if (!file || file.until < Date.now() || !files.has(file.key)) return app(request, response);
      response.setHeader("Content-Type", "application/pdf");
      response.end(files.get(file.key));
    });
    loop = (async () => {
      while (!stop.signal.aborted) {
        await discovery.schedule();
        for (const perform of work) await perform();
        await delay(150, undefined, { signal: stop.signal }).catch(() => {});
      }
    })();
    // Capture a rejection until the test tears down the fixture.
    void loop.catch(error => stop.abort(error));
    return { origin, api, workspaceId, close };
  } catch (error) {
    await close();
    throw error;
  }
}
