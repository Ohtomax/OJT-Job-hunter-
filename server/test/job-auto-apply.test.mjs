import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { jobFixture, dbOptions } from "./fixtures/job-search.mjs";
import { createJobHandler } from "../dist/modules/job-ai/job-handler.js";
import { searchOptions } from "../dist/modules/job-ai/options.js";
import { applicationBlock } from "../dist/modules/job-ai/auto-apply.js";

const run = { id: randomUUID(), started: Date.now() - 1000, searches: 1, sending: true,
  evidence: ["My CV lists React"], auto_apply: { channel: "email", daily_cap: 2 },
  criteria: { engagement: "part_time", titles: ["Developer"], requirements: ["React"],
    locations: ["Philippines"], modes: ["remote"], exclusions: ["Senior"] } };
const description = "Part-time in the Philippines. Required skills: React. Email your CV to careers@example.test.";

test("automatic filters fail closed on other jobs, declarations, prior matches and missing answers", () => {
  const posting = { job_ai_run: run.id, first_seen_at: new Date(), availability: "open", platform: "jobstreet",
    title: "Web Developer", location: "Manila, Philippines", match_score: 70, description };
  const check = patch => applicationBlock({ ...run, rule: { min_match_score: 60 } }, { ...posting, ...patch });
  assert.equal(check({}), undefined);
  for (const text of ["Unpaid", "Volunteering", "No pay", "Part-time applicants are not accepted",
    "Not open to applicants from the Philippines", "Must be based in Canada", "Do not offer part-time"]) {
    assert.equal(check({ description: description + " " + text }),"outside_scope",text);
  }
  assert.equal(check({description:"Flexible schedule. Required skills: React."}),"outside_scope");
  assert.equal(check({title:"React Native Developer"}),"outside_scope");
  for (const patch of [{ match_score: 69 }, { job_ai_run: null }, { first_seen_at: new Date(0) },
    { location: "USA" }, { platform: "other" }, { title: "Web Developer OJT" }, { title: "Web Developer Intern" },
    { title: "Accountant" }, { availability: "closed" }, ...["Full time", "I certify", "Are you authorized?",
      "Expected salary", "Passport"].map(text => ({ description: description + " " + text }))]) assert.ok(check(patch));
});

test("new licensed matches queue one protected email, and portal-only jobs remain manual", dbOptions, async context => {
  const { admin, pool, owner, transaction, cv, add } = await jobFixture(context);
  const { rules: [rule] } = await transaction(db => searchOptions(db,true));
  const isolated = { async connect() {
    const db = await pool.connect();
    const query = db.query.bind(db);
    return new Proxy(db, { get(target, key) {
      if (key !== "query") return Reflect.get(target,key);
      return async (sql,args) => {
        const result = await query(sql,args);
        if (sql.includes("as mailbox") && result.rows[0]) result.rows[0].mailbox = true;
        return result;
      };
    } });
  }};
  const plan = { generate: async () => JSON.stringify({
    fit: "recommend", summary: "React is a match.", gaps: "No gaps identified.",
    location: "Philippines", compensation: null, dates: null, matches: [{ requirement_id: "job-2", cv_evidence_id: "cv-1" }],
  }) };
  const handler = createJobHandler(isolated,owner,plan,[{ id: "licensed_test" }]);
  const active = { ...run, cv, rule, mailbox: randomUUID() };
  const addPosting = async (name, id, portal = false) => {
    const item = await add(name,"https://ph.jobstreet.com/job/" + id,{ description, portal });
    await admin.query("update app.listing_sources set platform='jobstreet' where id=$1", [item.source]);
    return item;
  };
  await addPosting("React Developer", 1);
  await handler.bind(active);
  try {
    const item = await addPosting("Web Developer", 2);
    const manual = await addPosting("PHP Developer", 3, true);
    for (let n=0; n<5 && await handler.analyze(active,()=>true,()=>{}); n++) { /* bounded replay */ }
    const state = async id => (await admin.query("select workflow from app.applications where id=$1",[id])).rows[0].workflow;
    assert.equal(await state(item.id), "queued");
    assert.equal(await state(manual.id), "portal_ready");
    assert.deepEqual(handler.results().automatic.reasons, { previously_seen: 1, unsupported_portal: 1 });
    assert.equal((await handler.deliveries()).pending, 1);
    assert.equal((await admin.query("select * from app.job_auto_intents")).rowCount, 1);
    assert.equal((await admin.query("select * from app.dispatches")).rowCount, 0);
  } finally { await handler.release(); }
});
