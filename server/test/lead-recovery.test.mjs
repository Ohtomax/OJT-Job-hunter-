import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { HttpError } from "../dist/http/errors.js";
import { inferenceSignal, providerError, readOutput, requestError } from "../dist/integrations/chatgpt-response.js";
import { createLeadAnalysis } from "../dist/modules/leads/lead-ai-router.js";

function stream(...events) {
  return readOutput(new Response(events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } }));
}

test("only lead analysis has a two-minute deadline and timeouts are retryable", t => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  const signal = inferenceSignal("lead_analysis");
  inferenceSignal();
  inferenceSignal("web");
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [120000, 45000, 45000]);
  const failure = requestError(new TypeError("private error"), signal);
  assert.equal(failure.category, "timeout");
  assert.ok(failure.retryable);
  assert.equal(requestError(new TypeError(), new AbortController().signal).category, "network");
});

test("only a completed stream returns text, including after partial output", async () => {
  const delta = { type: "response.output_text.delta", delta: "partial" };
  assert.equal((await stream(delta, { type: "response.completed" })).text, "partial");
  await assert.rejects(stream(delta), { category: "interrupted", retryable: true });
  await assert.rejects(stream(delta, { type: "response.incomplete" }), { category: "invalid_response", retryable: false });
  await assert.rejects(stream(delta, { type: "response.failed", response: { error: {
    code: "subscription_sharing_usage_limit_exceeded" } } }), { code: "chatgpt_usage_limit" });
  await assert.rejects(stream({ type: "error", code: "subscription_sharing_usage_unavailable" }),
    { category: "usage_unavailable", retryable: true });
  await assert.rejects(stream({ type: "error", code: "subscription_sharing_unsupported_capability" }),
    { category: "request_rejected", retryable: false });
});

const lead = { id: "project", version: "1", title: "Booking website", excerpt: "Booking website for a clinic.",
  contact_instruction: "proposal" };
const answer = JSON.stringify({ fit: "possible", skills: [], need: "Clinic website", rationale: "Booking form required.",
  evidence: "Booking website", gap: "Calendar requirements", approach: "Start with the booking flow.",
  question: "Which calendar should be used?" });

function run(t, responses, limit = 3) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = { reads: [], calls: [], saved: [], lead, connected: true };
  const db = {
    release() {},
    async query(sql, values) {
      if (sql.includes("lead_for_analysis")) {
        fixture.reads.push(values[3]);
        if (fixture.readError) throw new Error("private read failure");
        return { rows: [fixture.lead] };
      }
      if (sql.includes("save_lead_analysis")) {
        if (fixture.saveError) throw new Error("private save failure");
        fixture.saved.push(values[1]);
        return { rows: [{ saved: true }] };
      }
    },
  };
  const controller = createLeadAnalysis({ connect: async () => db }, "owner", {
    connected: () => fixture.connected,
    async generate(_owner, _instructions, _input, mode) {
      fixture.calls.push(mode);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response;
    },
  });
  controller.start("freelancer", { consent: true, skills: [], limit });
  return Object.assign(fixture, { controller, async tick(ms) {
    t.mock.timers.tick(ms);
    await setImmediate();
    return controller.status("freelancer");
  } });
}

test("retry waits, rechecks the same lead and saves a completed result within the cap", async t => {
  const batch = run(t, [providerError(503), answer], 2);
  assert.deepEqual(await batch.tick(100), {
    state: "retrying", failure: "temporary", limit: 2, attempted: 1, completed: 0, skipped: 0,
  });
  await batch.tick(9999);
  assert.equal(batch.calls.length, 1);
  assert.deepEqual(await batch.tick(1), { state: "request_cap", limit: 2, attempted: 2, completed: 1, skipped: 0 });
  assert.deepEqual(batch.reads, [null, lead.id]);
  assert.deepEqual(batch.calls, ["lead_analysis", "lead_analysis"]);
  assert.deepEqual(batch.saved, [lead.id]);
});

test("a busy connection does not consume the retry or allow a second retry", async t => {
  const batch = run(t, [providerError(408), new HttpError(409, "chatgpt_generation_pending", "busy"), providerError(503)]);
  await batch.tick(100);
  assert.equal((await batch.tick(10000)).attempted, 1);
  await batch.tick(5000);
  assert.deepEqual(await batch.tick(60000), {
    state: "unavailable", failure: "temporary", limit: 3, attempted: 2, completed: 0, skipped: 0,
  });
  assert.deepEqual(batch.reads, [null, lead.id, lead.id]);
});

for (const change of ["stop", "disconnect", "changed", "ineligible"]) {
  test("pending retry does not resend after " + change, async t => {
    const batch = run(t, [providerError(503), answer]);
    await batch.tick(100);
    if (change === "stop") batch.controller.stop("freelancer");
    if (change === "disconnect") batch.connected = false;
    if (change === "changed") batch.lead = { ...lead, version: "2" };
    if (change === "ineligible") batch.lead = undefined;
    const status = await batch.tick(10000);
    assert.equal(batch.calls.length, 1);
    assert.equal(status.skipped, ["changed", "ineligible"].includes(change) ? 1 : 0);
    assert.equal(status.failure, undefined);
  });
}

for (const [http, limit, failure] of [[408, 1, "timeout"], [403, 3, "access_denied"], [400, 3, "request_rejected"]]) {
  test("no retry on " + failure + " with cap " + limit, async t => {
    const batch = run(t, [providerError(http)], limit);
    await batch.tick(100);
    assert.deepEqual(await batch.tick(60000), { state: "unavailable", failure, limit, attempted: 1, completed: 0, skipped: 0 });
    assert.equal(batch.calls.length, 1);
  });
}

test("a plan limit stops both modules, retaining earlier saved analyses", async t => {
  const batch = run(t, [answer, providerError(429)]);
  await batch.tick(100);
  batch.controller.start("facebook", { consent: true, skills: [], limit: 2 });
  const status = await batch.tick(5000);
  assert.equal(status.state, "usage_limit");
  assert.equal(status.completed, 1);
  assert.deepEqual(batch.saved, [lead.id]);
  assert.equal(batch.controller.status("facebook").state, "usage_limit");
});

test("a local save failure never resends the request or reveals diagnostic text", async t => {
  const batch = run(t, [answer]);
  batch.saveError = true;
  await batch.tick(100);
  assert.deepEqual(await batch.tick(60000), {
    state: "unavailable", failure: "save_failed", limit: 3, attempted: 1, completed: 0, skipped: 0,
  });
  assert.equal(batch.calls.length, 1);
});

test("a failed eligibility check stops before using any requests", async t => {
  const batch = run(t, []);
  batch.readError = true;
  assert.deepEqual(await batch.tick(100), {
    state: "unavailable", failure: "read_failed", limit: 3, attempted: 0, completed: 0, skipped: 0,
  });
  assert.equal(batch.calls.length, 0);
});
