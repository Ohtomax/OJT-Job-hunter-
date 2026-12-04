import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { revokeGoogleGrant } from "../dist/integrations/google-mail-auth.js";

test("Google revocation uses the token in a POST body", async (context) => {
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://oauth2.googleapis.com/revoke");
    assert.equal(options.method, "POST");
    assert.equal(options.body.get("token"), "synthetic-only");
    return new Response(null, { status: 200 });
  });
  await revokeGoogleGrant(Buffer.from("synthetic-only"));
});

test("disconnect erases the active grant before revocation and repeat requests are safe", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const config = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const worker = new pg.Pool({ ...config, user: "ojt_dispatch_fixture", max: 1 });
  const poller = new pg.Pool({ ...config, user: "ojt_mail_poll_fixture", max: 1 });
  context.after(() => Promise.all([admin.end(), pool.end(), worker.end(), poller.end()]));
  const owner = randomUUID();
  const connection = randomUUID();
  const email = `${connection}@example.test`;
  let revocations = 0;
  let outboundExistedDuringRevocation;
  await admin.query("insert into auth.users(id) values ($1)", [owner]);
  await admin.query("insert into app.profiles (user_id) values ($1)", [owner]);
  await admin.query(`insert into app.gmail_connections (
       id,user_id,google_subject,mailbox_email,state,connected_at,token_ciphertext,wrapped_key,
       kms_key_ref,nonce,auth_tag,crypto_version
     ) values ($1::uuid,$2,$1::uuid::text,$3,'connected',now(),$4,$5,'fixture-key',$6,$7,1)`,
    [connection, owner, email, Buffer.from("ciphertext-only"), Buffer.from("wrapped"), Buffer.alloc(12), Buffer.alloc(16)]);
  await admin.query(`insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values ($1,'dispatch','disconnect-fixture','{}',now(),2)`, [owner]);
  const { rows } = await worker.query("select * from app.claim_job('dispatch',60)");
  const job = rows[0];
  assert.equal(job.user_id, owner);

  async function workerHasToken() {
    const lease = await worker.connect();
    try {
      await lease.query("begin");
      await lease.query("select set_config('app.job_id',$1,true),set_config('app.lease_token',$2,true)",
        [job.job_id, job.lease_token]);
      const result = await lease.query("select id from app.gmail_connections where id = $1", [connection]);
      await lease.query("commit");
      return result.rowCount > 0;
    } finally {
      lease.release();
    }
  }

  const app = createApp({
    pool, webOrigin: "http://localhost:5173",
    rateStore: { retryAfter: async () => 0 },
    authenticate: async () => ({ userId: owner }),
    gmailRevocation: {
      encryption: {
        open: async (_envelope, binding) => {
          assert.deepEqual(binding, { purpose: "gmail_refresh", userId: owner, recordId: connection });
          return Buffer.from("synthetic-only");
        },
      },
      revoke: async (token) => {
        revocations += 1;
        assert.equal(Buffer.from(token).toString(), "synthetic-only");
        outboundExistedDuringRevocation = await workerHasToken();
        throw new Error("Synthetic upstream revocation outage");
      },
    },
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/v1/gmail/connection`;
  const headers = { Authorization: "Bearer ey.a.b" };

  const active = await (await fetch(url, { headers })).json();
  assert.deepEqual(Object.keys(active).sort(), ["connected_at", "last_sync_at", "mailbox_email", "status"]);
  assert.equal(active.mailbox_email, email);
  assert.equal(active.status, "connected");
  assert.equal(await workerHasToken(), true);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 204);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 204);
  assert.equal(revocations, 1);
  assert.equal(outboundExistedDuringRevocation, false);
  assert.deepEqual(await (await fetch(url, { headers })).json(),
    { status: "disconnected", mailbox_email: null, connected_at: null, last_sync_at: null });
  const erased = await admin.query("select state, token_ciphertext, wrapped_key from app.gmail_connections where id=$1", [connection]);
  assert.deepEqual(erased.rows[0], { state: "disconnected", token_ciphertext: null, wrapped_key: null });
  const replacement = randomUUID();
  await admin.query(`insert into app.gmail_connections (
       id,user_id,google_subject,mailbox_email,state,connected_at,token_ciphertext,wrapped_key,
       kms_key_ref,nonce,auth_tag,crypto_version
     ) values ($1::uuid,$2,$1::uuid::text,$3,'connected',now(),$4,$5,'fixture-key',$6,$7,1)`,
    [replacement, owner, `${replacement}@example.test`, Buffer.from("replacement-ciphertext"),
      Buffer.from("wrapped"), Buffer.alloc(12), Buffer.alloc(16)]);
  await admin.query(`insert into app.jobs (user_id, kind, dedupe_key, payload, available_at, max_attempts)
    values ($1,'poll_thread','historical-thread',$2,now(),2)`, [owner, { gmail_connection_id: connection }]);
  const pollJob = (await poller.query("select * from app.claim_job('poll_thread',60)")).rows[0];
  assert.equal(pollJob.user_id, owner);
  await poller.query("select set_config('app.job_id',$1,false), set_config('app.lease_token',$2,false)",
    [pollJob.job_id, pollJob.lease_token]);
  assert.equal((await poller.query("select id from app.gmail_connections")).rowCount, 0);
  assert.equal((await poller.query("select app.finish_job($1,$2,null,null) as done", [pollJob.job_id, pollJob.lease_token])).rows[0].done, true);
  await worker.query("select set_config('app.job_id',$1,false),set_config('app.lease_token',$2,false)",
    [job.job_id, job.lease_token]);
  assert.equal((await worker.query("select app.finish_job($1,$2,null,null) as done", [job.job_id, job.lease_token])).rows[0].done, true);
});
