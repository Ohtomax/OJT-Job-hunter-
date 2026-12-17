import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { providerError, readOutput } from "../dist/integrations/chatgpt-response.js";
import { createSearchSession, cvExcerpts } from "../dist/modules/job-ai/search-session.js";
import { jobController } from "../dist/modules/job-ai/job-ai-router.js";
import { createJobHandler } from "../dist/modules/job-ai/job-handler.js";
import { searchWeb } from "../dist/modules/job-ai/web-search.js";

function setup() {
  const rule = { id: randomUUID(), version: 1, name: "Private label", mode: "approval_queue", target_titles: ["Web Developer"],
    required_keywords: ["React"], excluded_keywords: ["Senior"], locations: ["Philippines"], work_modes: ["remote"] };
  const options = { rules: [rule], cv: randomUUID(), evidence: ["My CV lists React"], paused: false, live: false };
  const input = { rule: rule.id, version: 1, cv: options.cv, brief: "Remote web contracts", engagement: "contract", consent: true };
  const result = { titles: ["Frontend engineer"], requirements: [], exclusions: [], locations: [], modes: ["remote"] };
  const plan = { connected: () => true, generate: async (_, __, data) => {
    assert.deepEqual(data, { brief: input.brief, engagement: input.engagement });
    return JSON.stringify(result);
  }};
  const session = createSearchSession(randomUUID(), plan, async () => options);
  const settings = { sharing: true, evidence: [0], searches: 1, hourly: false, analyses: 2, sending: false };
  const calls = [];
  const handler = { bind: async () => {}, results: () => [], search: async () => calls.push("search"),
    analyze: async (run, valid, charge) => { charge(); calls.push("analysis"); return true; } };
  const controller = jobController(session, handler);
  return { session, controller, input, settings, result, rule, options, plan, calls, handler };
}

test("brief interpretation only sees public input, preserves gates and binds selected CV excerpts", async () => {
  const { session, controller, input, settings, result } = setup();
  assert.deepEqual(cvExcerpts({ skills: [{ name: "React" }, { name: "example@test.com" }] }, null), ["My CV lists React"]);
  await assert.rejects(session.preview({ ...input, consent: false }));
  await assert.rejects(session.preview({ ...input, brief: "contact me at name@example.test" }));
  result.modes = ["onsite"];
  await assert.rejects(session.preview(input));
  result.modes = [];
  const preview = await session.preview(input);
  assert.deepEqual(preview.criteria.titles, ["Web Developer","Frontend engineer"]);
  assert.deepEqual(preview.criteria.requirements, ["React"]);
  assert.deepEqual(preview.criteria.modes, ["remote"]);
  assert.equal(preview.evidence, undefined);
  const body = { ...settings, preview: preview.id };
  for (const bad of [{ sharing: false }, { sending: true }, { searches: 2 }, { searches: 0 }, { analyses: 51 }, { evidence: [5] }]) {
    await assert.rejects(controller.start({ ...body, ...bad }));
  }
  await controller.start(body);
  assert.deepEqual(session.active().evidence, ["My CV lists React"]);
  controller.stop();
  await assert.rejects(controller.start(body));
});

test("pause, stop, caps, disconnection, restart and stale rule prevent further work", async () => {
  const { session, controller, input, settings, options, plan, calls, rule } = setup();
  const start = async () => controller.start({ ...settings, preview: (await session.preview(input)).id });
  options.paused = true;
  await assert.rejects(start);
  options.paused = false;
  const cv = options.cv;
  options.cv = null;
  await assert.rejects(start);
  options.cv = cv;
  await start();
  controller.pause({ paused: true });
  await controller.tick();
  assert.deepEqual(calls, []);
  controller.pause({ paused: false });
  await controller.tick();
  await controller.tick();
  await controller.tick();
  assert.deepEqual(calls, ["search", "analysis", "analysis"]);
  assert.equal(controller.status().state, "analysis_limit");
  await start();
  plan.connected = () => false;
  assert.equal(controller.status().state, "disconnected");
  plan.connected = () => true;
  assert.equal(controller.status().state, "ready");
  await start();
  rule.version++;
  await controller.tick();
  assert.equal(controller.status().failure, "search_changed");
  assert.equal(setup().session.active(), undefined);
});

test("late results lose authorization even across pause and resume", async () => {
  const { session, controller, input, settings, handler } = setup();
  let current;
  handler.search = async (_, valid) => { current = valid; };
  await controller.start({ ...settings, preview: (await session.preview(input)).id });
  await controller.tick();
  controller.pause({ paused: true });
  controller.pause({ paused: false });
  assert.equal(current(), false);
  controller.stop();
});

test("only selected matching alerts can contribute to a run, and changed evidence stops subsequent calls", async () => {
  const { session, controller, input, settings, options, calls } = setup();
  const target = { id: randomUUID(), adapter_id: "linkedin_mail_ph", platform: "linkedin", revision: "2",
    employer: "Example", title: "Web Developer", link: "https://www.linkedin.com/jobs/view/123" };
  options.targets = [target, { ...target, id: randomUUID(), title: "Senior Web Developer" },
    { ...target, id: randomUUID(), title: "Accountant" }];
  const preview = await session.preview(input);
  assert.deepEqual(preview.targets, [target]);
  await assert.rejects(controller.start({ ...settings, preview: preview.id, targets: [options.targets[1].id] }));
  await controller.start({ ...settings, preview: preview.id });
  assert.deepEqual(session.active().targets, []);
  controller.stop();
  const second = await session.preview(input);
  await controller.start({ ...settings, preview: second.id, targets: [target.id] });
  options.targets = [{ ...target, employer: "Changed" }];
  await controller.tick();
  assert.equal(controller.status().failure, "search_changed");
  assert.deepEqual(calls, []);
});

test("automatic part-time runs require one explicit capped email consent and watch local matches only", async () => {
  const { session, controller, rule, options, input, settings, handler, calls } = setup();
  rule.mode = "auto_send";
  rule.daily_email_cap = 4;
  options.mailbox = randomUUID();
  input.engagement = "part_time";
  const preview = (await session.preview(input)).id;
  const auto_apply = { channel: "email", daily_cap: 4 };
  const body = { ...settings, preview, sending: true, auto_apply };
  await assert.rejects(controller.start(body));
  options.live = true;
  await assert.rejects(controller.start(body));
  options.licensed = true;
  const mailbox = options.mailbox;
  options.mailbox = randomUUID();
  await assert.rejects(controller.start(body));
  options.mailbox = mailbox;
  for (const value of [undefined, { ...auto_apply, channel: "portal" }, ...[0,5,6,1.5].map(daily_cap => ({ ...auto_apply, daily_cap }))]) {
    await assert.rejects(controller.start({ ...body, auto_apply: value }));
  }
  let closed = false;
  handler.release = async () => { closed = true; };
  await controller.start(body);
  assert.throws(() => controller.pause({ paused: true }));
  await controller.tick();
  assert.deepEqual(calls, ["analysis"]);
  await controller.stop();
  assert.equal(closed, true);
  await controller.tick();
  assert.deepEqual(calls, ["analysis"]);
});

test("a failed preview retains no runnable search and a manual retry accepts a completed part-time response", async () => {
  const { session, controller, input, settings, plan, result, calls } = setup();
  const previous = await session.preview(input);
  const request = { ...input, engagement: "part_time", brief: "Part-time backend developer" };
  let attempts = 0;
  plan.generate = async () => {
    attempts++;
    const event = { type: "response.completed", response: { status: "completed", output: [
      { type: "message", role: "assistant", status: "completed", content: [
        { type: "output_text", text: attempts === 2 ? "invalid private text" : JSON.stringify(result) },
      ] },
    ] } };
    const payload = attempts === 1 ? "data: " + JSON.stringify({ type: "response.incomplete" }) : "data: " + JSON.stringify(event);
    return (await readOutput(new Response(payload + "\r\r", { headers: { "Content-Type": "text/event-stream" } }))).text;
  };
  await assert.rejects(session.preview(request), /incomplete/i);
  await assert.rejects(controller.start({ ...settings, preview: previous.id }), { code: "search_changed" });
  assert.equal(attempts, 1);
  await assert.rejects(session.preview(request), /ChatGPT.*search criteria/i);
  assert.equal(attempts, 2);
  assert.deepEqual(calls, []);
  assert.ok(!session.active());
  const preview = await session.preview(request);
  assert.equal(preview.criteria.engagement, "part_time");
  assert.deepEqual(preview.criteria.titles, ["Web Developer", "Frontend engineer"]);
  assert.equal(attempts, 3);
  assert.deepEqual(calls, []);
});

test("web search preserves safe ChatGPT diagnostics, stops once and clears on a fresh start", async () => {
  const { session, controller, input, settings, handler } = setup();
  const start = async () => controller.start({ ...settings, preview: (await session.preview(input)).id });
  const responses = [
    [() => readOutput(new Response(null)), /empty response/],
    [() => readOutput(new Response("private detail", { headers: { "Content-Type": "text/html" } })), /HTML/],
    [() => { throw providerError(403); }, /denied/i],
    [() => { throw providerError(400); }, /rejected/i],
    [() => { throw providerError(408); }, /timed out/i],
  ];
  for (const [search, reason] of responses) {
    handler.search = run => searchWeb({ search }, "owner", run.criteria);
    const fresh = await start();
    assert.equal(fresh.failure, undefined);
    assert.equal(fresh.failure_message, undefined);
    assert.equal(fresh.failed_operation, undefined);
    await controller.tick();
    await controller.tick();
    const status = controller.status();
    assert.equal(status.state, "failed");
    assert.equal(status.searched, 1);
    assert.equal(status.analyzed, 0);
    assert.equal(status.failed_operation, "search");
    assert.match(status.failure_message, reason);
    assert.doesNotMatch(JSON.stringify(status), /private detail/);
  }
});

test("database failures during matching stay separate from provider and unknown failures", async () => {
  const { session, controller, input, settings, handler } = setup();
  const pool = { connect: async () => { throw new Error("private database connection"); } };
  const plan = { search: async () => ({ text: "NO_MATCHES", items: [
    { type: "web_search_call", status: "completed", action: { type: "search" } },
  ] }) };
  handler.search = createJobHandler(pool, "owner", plan, []).search;
  await controller.start({ ...settings, preview: (await session.preview(input)).id });
  await controller.tick();
  assert.equal(controller.status().failure, "local_database");
  assert.doesNotMatch(JSON.stringify(controller.status()), /private database/);
  handler.search = async () => {};
  handler.analyze = async () => { throw new Error("private details"); };
  await controller.start({ ...settings, preview: (await session.preview(input)).id });
  await controller.tick();
  await controller.tick();
  assert.equal(controller.status().failed_operation, "analyze");
  assert.equal(controller.status().failure, "unexpected_failure");
  assert.doesNotMatch(JSON.stringify(controller.status()), /private details/);
});
