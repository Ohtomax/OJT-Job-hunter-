import assert from "node:assert/strict";
import { test } from "node:test";
import { facebookGroupRoot, parseSourceCatalog } from "@ojt-job-hunter/server/source-catalog";
import { defaultLeadFilters } from "@ojt-job-hunter/server/lead-input";
import { assessLead } from "../dist/handlers/lead-matching.js";
import { leadPageSource, parseLeadPage, scanLeadPage } from "../dist/adapters/lead-page.js";

const project = leadPageSource().policy;
const root = "https://www.facebook.com/groups/1234/";
const group = leadPageSource(root).policy;
const card = (title = "Build a website", link = "/projects/web-design/build-site-423456") =>
  '<div class="JobSearchCard-item"><a class="JobSearchCard-primary-heading-link" href="' + link + '?track=1">' + title +
  '</a><p class="JobSearchCard-primary-description">Need a website for my restaurant</p><div>$250 USD Average bid</div></div>';
const groupHtml = '<div role="feed"><div role="article"><a href="/groups/1234/posts/818?x=1">Date</a>' +
  '<div data-ad-preview="message">LF gagawa ng booking website. Comment only.</div></div></div>';

test("page registration restricts targets and attribution to a single public page", () => {
  assert.equal(facebookGroupRoot("https://facebook.com/groups/1234"), root);
  for (const url of [root+"posts/1", root+"?user=1", root+"#x", "https://www.facebook.com.evil.test/groups/1/",
    "http://facebook.com/groups/1", "https://facebook.com/groups/../", "https://facebook.com/groups/feed/"]) {
    assert.equal(facebookGroupRoot(url), null);
    assert.throws(() => leadPageSource(url));
  }
  for (const spec of [{ ...project, targets: group.targets }, { ...group, links: project.links },
    { ...group, requests_per_minute: 5 }, { ...project, targets: [...project.targets, ...group.targets] }]) {
    assert.throws(() => parseSourceCatalog([spec]));
  }
});

test("Freelancer keeps project links, excludes employment and never treats average bids as budgets", () => {
  const result = parseLeadPage(project, card() + card("Full-time designer") + card("Web developer OJT"));
  assert.equal(result.rejected, 2);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].link, "https://www.freelancer.com/projects/web-design/build-site-423456");
  assert.equal(result.entries[0].budget_min, undefined);
  assert.throws(() => parseLeadPage(project, card("Build site", "https://example.org/projects/fake/test-55")));
});

test("group posts must have a same-group attribution, actual request and no conflicting links", () => {
  const [post] = parseLeadPage(group, groupHtml).entries;
  assert.equal(post.contact_instruction, "public_reply");
  assert.equal(post.link, root + "posts/818");
  assert.equal(assessLead({ ...post, module: "facebook" }, defaultLeadFilters).decision, "matched");
  const sample = text => parseLeadPage(group, groupHtml.replace("LF gagawa ng booking website. Comment only.", text));
  for (const text of ["Magkano magpagawa ng website?", "Need an online booking system.", "Looking for someone to build my website.", "LF online shop for my bakery."]) {
    const [entry] = sample(text).entries;
    assert.equal(assessLead({ ...entry, module: "facebook" }, defaultLeadFilters).decision, "matched");
  }
  assert.equal(sample("Looking for a tutor for my child").entries.length, 0);
  assert.equal(sample("I build websites. PM for rates.").entries.length, 0);
  assert.equal(assessLead({ ...sample("LF affordable web developer.").entries[0], module: "facebook" },
    defaultLeadFilters).decision, "review");
  assert.throws(() => parseLeadPage(group, groupHtml.replace("1234", "9999")));
  assert.throws(() => parseLeadPage(group, groupHtml.replace("</a>", '</a><a href="/groups/1234/posts/47"></a>')));
  assert.equal(parseLeadPage(group, groupHtml.replace("LF", "Internship")).rejected, 1);
});

test("login, challenge and layout changes never report zero success", () => {
  for (const source of [project, group]) {
    for (const html of ['<input type="password">','<div id="captcha"></div>', "<main>No content</main>"])
      assert.throws(() => parseLeadPage(source, html), error => error.code.startsWith("browser_"));
  }
});

test("isolated browser reads only the approved page", { skip: process.platform !== "darwin" }, async () => {
  for (const [policy, markup] of [[project, card()], [group, groupHtml]]) {
    const visits = [];
    const result = await scanLeadPage(policy, { read: async (_, url) => {
      visits.push(url.href);
      return markup + '<script src="https://example.org/extra.js"></script>';
    } });
    assert.deepEqual(visits, [policy.scope]);
    assert.equal(result.entries.length, 1);
  }
});

test("page worker handles independent schedules, drafts, replay, stop and login failures", {
  skip: !process.env.OJT_LEAD_PAGES_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const { default: pg } = await import("pg");
  const { runLeadPage } = await import("../dist/handlers/lead-page-job.js");
  const { createAlertIntakeWorker } = await import("../dist/handlers/alert-intake-job.js");
  const { syncSourceCatalog } = await import("../dist/adapters/source-registry.js");
  const { createLeadEvaluationWorker } = await import("../dist/handlers/lead-evaluation-job.js");
  function fixture(user) {
    const pool = new pg.Pool({ database: process.env.OJT_LEAD_PAGES_FIXTURE_DB, host: "127.0.0.1",
      port: Number(process.env.OJT_FIXTURE_PG_PORT), user });
    context.after(() => pool.end());
    return pool;
  }
  const admin = fixture("ojt_fixture");
  const discovery = fixture("ojt_discovery_worker_fixture");
  const intake = fixture("ojt_alert_intake_fixture");
  const evaluation = fixture("ojt_lead_evaluation_fixture");
  const api = fixture("ojt_api_fixture");
  const owner = crypto.randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await api.query("select set_config('app.user_id',$1,false)", [owner]);
  const add = async () => (await api.query("select app.add_facebook_group($1) as id", [root])).rows[0].id;
  const id = await add();
  assert.ok(id);
  assert.equal(await add(), id);
  await syncSourceCatalog(discovery, [leadPageSource()]);
  const sources = (await api.query("select * from app.discovery_sources")).rows;
  assert.equal(sources.length, 2);
  let action = "match";
  let visits = 0;
  const scan = async (policy, options) => {
    visits++;
    if (action === "login") return parseLeadPage(policy, '<input type="password">');
    if (action === "stop") {
      const run = (await api.query("select id from app.discovery_runs where finished_at is null")).rows[0];
      await api.query("select app.request_discovery_stop($1)", [run.id]);
    }
    assert.equal(options.mode, "background");
    return parseLeadPage(policy, policy.module === "facebook" ? groupHtml : card());
  };
  const pass = () => createAlertIntakeWorker(intake, undefined, [], (...args) => runLeadPage(...args, scan))();
  const evaluate = createLeadEvaluationWorker(evaluation);
  assert.equal(await pass(), false);
  for (const source of sources) {
    assert.equal(source.enabled, false);
    assert.equal((await api.query("select app.update_discovery_source($1,$2,true,60) as result",
      [source.id, source.version])).rows[0].result, "updated");
    assert.equal(await pass(), true);
    assert.equal(await evaluate(), true);
  }
  const leads = await admin.query("select decision,draft_text from app.leads");
  assert.equal(leads.rowCount, 2);
  assert.ok(leads.rows.every(row => row.decision === "matched" && row.draft_text));
  for (const [module, channel] of [["freelancer", "proposal"], ["facebook", "public_reply"]]) {
    const result = await api.query("select * from app.lead_for_analysis($1,repeat('a',64),'{}',null)", [module]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.rows[0].contact_instruction, channel);
    assert.match(result.rows[0].excerpt, /website/);
  }
  assert.equal(await pass(), false);
  async function due() {
    await admin.query("update app.discovery_runs set started_at=statement_timestamp()-interval '5 minutes'");
    await admin.query("update app.discovery_sources set next_due_at=null where id=$1", [id]);
    await pass();
    return (await admin.query("select * from app.discovery_runs where source_id=$1 order by started_at desc limit 1", [id])).rows[0];
  }
  await syncSourceCatalog(discovery, [leadPageSource()]);
  assert.equal((await due()).duplicate_count, 1);
  action = "stop";
  assert.equal((await due()).status, "cancelled");
  action = "login";
  assert.equal((await due()).reason, "browser_login_required");
  await due();
  assert.equal(visits, 5);
  await api.query("select app.update_automation_settings(1,null,true)");
  await admin.query("update app.discovery_sources set next_due_at=null where module='freelancer'");
  await due();
  assert.equal(visits, 5);
  assert.equal((await admin.query("select id from app.leads")).rowCount, 2);
  assert.equal((await admin.query("select id from app.jobs where kind not in ('ingest_alert','evaluate_lead')")).rowCount, 0);
});

test("only explicit project-card status establishes open availability on the Freelancer category page", () => {
  const listing = card();
  const status = (value) => listing.replace('<div class="JobSearchCard-item">',
    `<div class="JobSearchCard-item" data-project-status="${value}">`);
  assert.equal(parseLeadPage(project,status("open")).entries[0].availability,"open");
  assert.equal(parseLeadPage(project,listing.replace("Need a website","Open · Need a website")).entries[0].availability,"unknown");
  assert.equal(parseLeadPage(project,status("closed")).entries.length,0);
});
