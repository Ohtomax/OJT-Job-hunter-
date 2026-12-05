import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { createClient } from "@supabase/supabase-js";
import { createCandidateApi } from "../src/api/candidate.ts";
import { readProfile } from "../src/api/profile.ts";
import { createCandidateSession } from "../src/features/auth/session.ts";

const callback = "http://localhost:5173/auth/callback";
const fixturePublicKey = "ojt-synthetic-publishable-key";

function sessionStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

async function listen(server, context, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

test("confirmation links are scrubbed before exchanging codes and OTP fallback is scoped", async () => {
  const calls = [];
  const client = { auth: {
    exchangeCodeForSession: async (code) => {
      calls.push(["exchange", code]);
      return { data: { session: {} }, error: null };
    },
    verifyOtp: async (input) => {
      calls.push(["otp", input.type]);
      return { data: { session: {} }, error: null };
    },
  } };
  const session = createCandidateSession(client, sessionStorage(), callback);
  assert.equal(await session.completeCallback(new URL(`${callback}?code=fixture`), path => calls.push(["scrub", path])),
    "workspace");
  await session.verifyEmailCode("candidate@example.test", "234567", true);
  assert.equal(session.recoveryInProgress(), true);
  assert.deepEqual(calls, [["scrub", "/auth/callback"], ["exchange", "fixture"], ["otp", "recovery"]]);
});

test("Supabase signs up, confirms, recovers, refreshes and reaches the protected profile", {
  skip: !process.env.OJT_FIXTURE_AUTH || !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const [{ default: pg }, { createApp }, { createSupabaseAuthenticator }] = await Promise.all([
    import("pg"), import("../../server/dist/http/app.js"),
    import("../../server/dist/middleware/candidate-auth.js"),
  ]);
  const proxy = createServer((incoming, outgoing) => {
    const upstream = request({
      host: "127.0.0.1", port: 55444, method: incoming.method,
      path: incoming.url.replace(/^\/auth\/v1/, ""), headers: incoming.headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on("error", () => { outgoing.writeHead(502).end(); });
    incoming.pipe(upstream);
  });
  const authOrigin = await listen(proxy, context, 55446);
  const storage = sessionStorage();
  const client = createClient(authOrigin, fixturePublicKey, {
    auth: { flowType: "pkce", storage, detectSessionInUrl: false, autoRefreshToken: false },
  });
  const auth = createCandidateSession(client, storage, callback);
  const email = `candidate+${randomUUID()}@example.test`;
  const initialPassword = "OnlySynthetic-Initial-5427";
  const newPassword = "OnlySynthetic-Recovery-8193";

  async function readLink(type) {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const inboxResponse = await fetch("http://127.0.0.1:55445/api/v1/messages");
      assert.equal(inboxResponse.status, 200);
      const inbox = await inboxResponse.json();
      for (const entry of inbox.messages.filter(message => message.To.some(to => to.Address === email))) {
        const body = await (await fetch(`http://127.0.0.1:55445/api/v1/message/${entry.ID}`)).json();
        const content = `${body.Text}\n${body.HTML}`.replaceAll("&amp;", "&");
        const links = Array.from(content.matchAll(/https?:\/\/[^\s<>"']+\/verify\?[^\s<>"']+/g), match => new URL(match[0]));
        const link = links.find(candidate => candidate.searchParams.get("type") === type);
        if (link) return link;
      }
      await setTimeout(150);
    }
    throw new Error(`The fixture inbox did not receive a ${type} link.`);
  }

  async function followMail(type) {
    const link = await readLink(type);
    const verify = await fetch(link, { redirect: "manual" });
    assert.equal(verify.status, 303);
    const destination = new URL(verify.headers.get("location"));
    assert.equal(destination.origin + destination.pathname, callback);
    return auth.completeCallback(destination, path => assert.equal(path, "/auth/callback"));
  }

  assert.equal(await auth.signUp(email, initialPassword), null);
  await assert.rejects(auth.signIn(email, initialPassword), /confirmation status/);
  // A failed password grant leaves the signup verifier available to the callback.
  assert.equal(await followMail("signup"), "workspace");
  await auth.signOut();
  await auth.signIn(email, initialPassword);
  await auth.signOut();
  await auth.requestRecovery(email);
  assert.equal(await followMail("recovery"), "password");
  await auth.updatePassword(newPassword);
  const session = await auth.refresh();
  assert.ok(session);

  const database = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...database, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...database, user: "ojt_api_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  await admin.query("insert into auth.users (id) values ($1)", [session.user.id]);
  const app = createApp({
    pool, rateStore: { retryAfter: async () => 0 }, webOrigin: "http://localhost:5173",
    authenticate: createSupabaseAuthenticator({
      supabaseUrl: authOrigin, supabasePublishableKey: fixturePublicKey, audience: "authenticated",
    }),
  });
  const apiOrigin = await listen(createServer(app), context);
  const profile = await readProfile(createCandidateApi(`${apiOrigin}/api/v1`, session.user.id, auth));
  assert.equal(profile.user_id, session.user.id);
  assert.equal(profile.time_zone, "Asia/Manila");

  await auth.signOut();
  assert.equal(await auth.getSession(), null);
  await assert.rejects(auth.signIn(email, initialPassword), /Sign-in failed/);
  await auth.signIn(email, newPassword);
  assert.equal((await auth.getSession()).user.id, session.user.id);
  await auth.signOut();
});
