import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../dist/http/app.js";
import { HttpError } from "../dist/http/errors.js";
import { createChatgptPlan } from "../dist/integrations/chatgpt-plan.js";

test("ChatGPT loopback verifies state, PKCE, identity and scope before using the plan", async () => {
  let authorization;
  let permitted = false;
  let streamMode = "complete";
  let exchanges = 0;
  const output = '{"matches":[]}';
  const connection = createChatgptPlan({
    hostId: async () => `urn:uuid:${randomUUID()}`,
    identify: async (token, clientId, nonce) => {
      assert.equal(token, "synthetic-identity");
      assert.equal(clientId, "synthetic-client");
      assert.equal(nonce, authorization.searchParams.get("nonce"));
      return "synthetic-subject";
    },
    request: async (url, init) => {
      if (url === "https://auth.openai.com/api/accounts/oauth/token") {
        exchanges++;
        assert.equal(init.body.get("client_id"), "synthetic-client");
        assert.equal(init.body.get("redirect_uri"), authorization.searchParams.get("redirect_uri"));
        assert.equal(init.body.get("resource"), "https://api.openai.com/v1");
        assert.equal(createHash("sha256").update(init.body.get("code_verifier")).digest("base64url"),
          authorization.searchParams.get("code_challenge"));
        return Response.json({ token_type: "Bearer", access_token: "synthetic-access", id_token: "synthetic-identity",
          expires_in: 3600, scope: permitted ? "openid chatgpt.tokens.use.direct" : "openid" });
      }
      assert.equal(init.headers.Authorization, "Bearer synthetic-access");
      if (url === "https://api.openai.com/v1/models") return Response.json({ models: [
        { visibility: "hidden", slug: "unsupported" }, { visibility: "list", slug: "fixture-model" },
      ] });
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(new Headers(init.headers).get("Accept"), "text/event-stream");
      if (streamMode === "search") {
        const body = JSON.parse(init.body);
        assert.equal(body.tool_choice, "required");
        assert.deepEqual(body.tools, [{ type: "web_search", filters: {
          allowed_domains: ["jobs.lever.co", "job-boards.greenhouse.io", "boards.greenhouse.io"],
        } }]);
        const items = [{ type: "web_search_call", status: "completed", action: { type: "search" } }];
        return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output: items } }) + "\n\n",
          { headers: { "Content-Type": "text/event-stream" } });
      }
      assert.deepEqual(JSON.parse(init.body), { model: "fixture-model", store: false, stream: true,
        instructions: "fixture", input: [{ role: "user", content: '{"role":"Intern"}' }] });
      if (streamMode === "quota") return new Response(null, { status: 429 });
      const delta = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: output })}\r\n\r\n`;
      const completed = 'data: {"type":"response.completed"}\n\n';
      const stream = new ReadableStream({ start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(delta.slice(0, 31)));
        controller.enqueue(encoder.encode(delta.slice(31) + (streamMode === "complete" ? completed : "")));
        controller.close();
      } });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  async function begin() {
    authorization = new URL(await connection.connect("candidate"));
    const callback = new URL(authorization.searchParams.get("redirect_uri"));
    assert.equal(callback.hostname, "127.0.0.1");
    assert.equal(callback.pathname, "/auth/callback");
    callback.search = new URLSearchParams({ state: authorization.searchParams.get("state"), code: "synthetic-code", client_id: "synthetic-client" });
    return callback;
  }
  let callback = await begin();
  assert.equal(authorization.searchParams.get("client_id"), "dynamic_agent_client");
  const wrongState = new URL(callback);
  wrongState.searchParams.set("state", "wrong");
  assert.equal((await fetch(wrongState)).status, 400);
  assert.equal(exchanges, 0);
  assert.equal(connection.connecting("candidate"), true);
  const denied = new URL(callback);
  denied.searchParams.delete("code");
  denied.searchParams.set("error", "access_denied");
  assert.equal((await fetch(denied)).status, 400);
  assert.equal(exchanges, 0);

  callback = await begin();
  assert.equal((await fetch(callback)).status, 400);
  assert.equal(connection.connected("candidate"), false);
  permitted = true;
  callback = await begin();
  assert.equal(authorization.searchParams.get("client_id"), "synthetic-client");
  callback.searchParams.delete("client_id");
  assert.equal((await fetch(callback)).status, 200);
  assert.equal(connection.connected("candidate"), true);
  assert.equal(connection.connected("other"), false);
  assert.equal(await connection.generate("candidate", "fixture", { role: "Intern" }), output);
  streamMode = "search";
  assert.equal((await connection.search("candidate", "public search", { roles: ["developer"] })).items[0].status, "completed");
  streamMode = "truncated";
  await assert.rejects(connection.generate("candidate", "fixture", { role: "Intern" }), { status: 502 });
  streamMode = "quota";
  await assert.rejects(connection.generate("candidate", "fixture", { role: "Intern" }), { status: 429 });
  connection.disconnect("candidate");
  await assert.rejects(connection.generate("candidate", "fixture", { role: "Intern" }), { status: 409 });
});

test("confirmed current excerpts produce a grounded suggestion without changing the application", async t => {
  const application = randomUUID(), source = randomUUID(), candidate = randomUUID(), other = randomUUID();
  const context = { result: "ok", full_name: "Fixture Candidate", source: { id: source, content_hash: "revision-1",
    title: "Platform Intern", company: "Fixture Labs", application_method: "direct_email",
    description: "Build React dashboards.\nContact recruiter@example.test", instructions: { letter_format: "pdf" } },
  cv: { projects: [{ title: "Dashboard", description: "Built a React dashboard.\nContact my-private@example.test" }] } };
  let version = 1;
  let busy = false;
  let provider = '{"matches":[{"requirement_id":"job-1","cv_evidence_id":"cv-1"}]}';
  const inputs = [];
  const auth = async token => ({ userId: token === "candidate.fixture.token" ? candidate : other });
  const pool = { async connect() {
    let identity;
    busy = true;
    return { async query(sql, params) {
      if (sql === "begin" || sql === "commit" || sql === "rollback") return;
      if (sql.startsWith("select set_config")) { identity = params[0]; return; }
      assert.match(sql, /^select app\.review_context/u);
      assert.deepEqual(params.slice(2), [source, "edit", null]);
      if (identity !== candidate || params[0] !== application) return { rows: [{ context: { result: "missing" } }] };
      return { rows: [{ context: params[1] === version ? context : { result: "version" } }] };
    }, release() { busy = false; } };
  } };
  const config = { pool, authenticate: auth, rateStore: { retryAfter: async () => 0 }, webOrigin: "http://localhost:5173" };
  async function start(chatgptPlan) {
    const server = createApp({ ...config, chatgptPlan }).listen(0, "127.0.0.1");
    t.after(() => new Promise(resolve => server.close(resolve)));
    await once(server, "listening");
    return (path, body, token = "candidate") => fetch(`http://127.0.0.1:${server.address().port}/api/v1${path}`, {
      method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}.fixture.token`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  const disabled = await start();
  assert.deepEqual(await (await disabled("/chatgpt/connection")).json(), { enabled: false, connected: false, connecting: false });
  const api = await start({ connected: () => true, connecting: () => false, async generate(owner, _instructions, input) {
    assert.equal(owner, candidate);
    assert.equal(busy, false);
    inputs.push(input);
    if (provider instanceof Error) throw provider;
    return provider;
  } });
  const endpoint = kind => `/applications/${application}/chatgpt-${kind}`;
  const selection = { expected_version: version, selected_source_id: source };
  assert.equal((await disabled(endpoint("preview"), selection)).status, 404);
  assert.equal((await api(endpoint("preview"), selection, "other")).status, 404);
  const previewResponse = await api(endpoint("preview"), selection);
  assert.equal(previewResponse.status, 200);
  const { input, confirmation } = await previewResponse.json();
  assert.equal(inputs.length, 0);
  assert.equal(input.requirements.length, 1);
  assert.equal(input.cv_evidence.length, 1);
  assert.doesNotMatch(JSON.stringify(input), /recruiter@|my-private@|Fixture Candidate/u);
  const confirmed = { ...selection, confirmation };
  version++;
  assert.equal((await api(endpoint("draft"), confirmed)).status, 409);
  version--;
  context.source.content_hash = "different-source-version";
  assert.equal((await api(endpoint("draft"), confirmed)).status, 409);
  context.source.content_hash = "revision-1";
  assert.equal(inputs.length, 0);
  const draft = await api(endpoint("draft"), confirmed);
  assert.equal(draft.status, 200);
  const suggested = await draft.json();
  assert.deepEqual(inputs[0], input);
  assert.deepEqual(suggested.matches, [{ requirement: "Build React dashboards.", cv_evidence: "Built a React dashboard." }]);
  assert.match(suggested.cover_letter, /Fixture Labs.*Built a React dashboard/su);
  provider = '{"matches":[{"requirement_id":"job-1","cv_evidence_id":"unverified"}]}';
  assert.equal((await api(endpoint("draft"), confirmed)).status, 502);
  provider = new HttpError(503, "chatgpt_unavailable", "Synthetic provider outage");
  assert.equal((await api(endpoint("draft"), confirmed)).status, 503);
});
