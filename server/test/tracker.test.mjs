import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { readSheet } from "read-excel-file/node";
import { createApp } from "../dist/http/app.js";
import { parseTrackerPage } from "../dist/modules/applications/tracker-query.js";

test("grid rejects invalid dates, scores, pagination and unknown filters", () => {
  for (const value of [{ applied_from: "2026-02-29" }, { min_score: "78", max_score: "20" }, { limit: "101" }, { owner: "somebody" }]) {
    assert.throws(() => parseTrackerPage(value), error => error.status === 422);
  }
  assert.equal(parseTrackerPage({ q: "  FIXTURE  " }).query.q, "fixture");
});

test("tracker pages combine filters, compare local dates, and bind tied and null cursor keys to the owner", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const cfg = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...cfg, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...cfg, user: "ojt_api_fixture" });
  const owner = randomUUID(), other = randomUUID();
  const hash = createHash("sha256").update("synthetic tracker fixture").digest();
  async function candidate(user) {
    await admin.query("insert into auth.users(id) values($1)", [user]);
    await admin.query("insert into app.profiles(user_id,time_zone) values($1,'Asia/Manila')", [user]);
    const rule = randomUUID(), cv = randomUUID();
    await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Fixture',array['Intern'],$3)", [user, rule, hash]);
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
      parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'cv.pdf','application/pdf',
      concat($1::uuid,'/cv/',$2::uuid,'/original.pdf'),1,$3,$3,'ready','Fixture','{}','fixture')`, [user, cv, hash]);
    return { user, rule, cv };
  }

  async function row({ user, rule, cv }, title, { score = 80, applied = "2026-12-04T16:30:00Z", secondBoard = false, status = "applied" } = {}) {
    const [role] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now()) returning id`, [user, title])).rows;
    const addSource = async platform => (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,
      company,title,description,application_method,portal_url,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      values($1,$2,$3,$3,$2::uuid::text,'Fixture Labs',$4,'Fixture','external_portal','https://example.test/apply','{}',$5,now(),now(),'open') returning id`,
    [user, role.id, platform, title, hash])).rows[0];
    const source = await addSource("linkedin");
    if (secondBoard) await addSource("jobstreet");
    return (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,
      cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,applied_at,derived_status)
      values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{}','{}','{}','fixture',$7,$8,$9,$10) returning id`,
    [user, role.id, title, rule, cv, source.id, score, applied ? "portal_submitted" : "portal_ready", applied, status])).rows[0].id;
  }

  const owned = await candidate(owner);
  const foreign = await candidate(other);
  const first = await row(owned, "Backend Intern", { secondBoard: true });
  const second = await row(owned, "Frontend Intern", { secondBoard: true });
  await row(owned, "Older Intern", { secondBoard: true, applied: "2026-12-04T15:59:59Z" });
  await row(owned, "Lower Score Intern", { secondBoard: true, score: 79 });
  await row(owned, "Different Status Intern", { secondBoard: true, status: "interview_invite" });
  const pending = await row(owned, "Pending 100% Intern", { applied: null, status: "prospect" });
  await row(foreign, "Foreign Intern", { secondBoard: true });

  const app = createApp({ pool, webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 },
    authenticate: async token => ({ userId: token === "ey.a.b" ? owner : other }) });
  const listener = app.listen(0, "127.0.0.1");
  context.after(async () => {
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await Promise.all([admin.end(), pool.end()]);
  });
  await once(listener, "listening");
  async function get(query, token = "ey.a.b") {
    const result = await fetch(`http://127.0.0.1:${listener.address().port}/api/v1/applications?${new URLSearchParams(query)}`,
      { headers: { Authorization: `Bearer ${token}` } });
    return { status: result.status, data: await result.json() };
  }
  const filters = { q: "Fixture", platform: "jobstreet", min_score: "80", max_score: "80", status: "applied",
    applied_from: "2026-12-05", applied_to: "2026-12-05", due: "none", sort: "match_score", direction: "asc", limit: "1" };
  const page = await get(filters);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.items[0].id, [first, second].sort()[0]);
  assert.deepEqual(page.data.items[0].platforms, ["jobstreet", "linkedin"]);
  assert.ok(!("user_id" in page.data.items[0]));
  const cursor = page.data.next_cursor;
  const tail = await get({ ...filters, q: " fixture ", cursor });
  assert.deepEqual(tail.data.items.map(item => item.id), [[first, second].sort()[1]]);
  assert.equal(tail.data.next_cursor, null);
  assert.equal((await get({ ...filters, cursor }, "ey.b.c")).status, 400);
  assert.equal((await get({ ...filters, sort: "role", cursor })).status, 400);
  assert.equal((await get({ ...filters, cursor: "not-a-cursor" })).status, 400);
  assert.deepEqual((await get({ q: "100%", sort: "applied_at" })).data.items.map(item => item.id), [pending]);
  const byDate = await get({ sort: "applied_at", direction: "desc" });
  assert.equal(byDate.data.items.at(-1).id, pending);

  await context.test("exports use the whole grid selection, keep typed literals, and reject overflow before writing an attachment", async fixture => {
    async function exportRows(query, token = "ey.a.b") {
      return fetch(`http://127.0.0.1:${listener.address().port}/api/v1/exports/applications?${new URLSearchParams(query)}`,
        { headers: { Authorization: `Bearer ${token}`, Origin: "http://localhost:5173" } });
    }
    const { limit, ...selection } = filters;
    const csv = await exportRows({ ...selection, format: "csv" });
    assert.equal(csv.status, 200, (csv.status === 200 ? "" : await csv.text()));
    assert.match(csv.headers.get("content-type"), /text\/csv; charset=utf-8/);
    assert.equal(csv.headers.get("cache-control"), "no-store, no-transform");
    assert.match(csv.headers.get("content-disposition"), /attachment; filename="?applications\.csv"?$/);
    assert.match(csv.headers.get("access-control-expose-headers"), /Content-Disposition/);
    const csvLines = (await csv.text()).trimEnd().split("\r\n");
    assert.deepEqual(csvLines.slice(1).map(line => line.split(",")[0]), [first, second].sort().map(id => `"${id}"`));
    assert.equal((await exportRows({ format: "csv", limit })).status, 422);
    assert.equal((await exportRows({ format: "csv", cursor })).status, 422);

    const xlsx = await exportRows({ ...selection, format: "xlsx" });
    assert.equal(xlsx.status, 200);
    const xlsxBytes = Buffer.from(await xlsx.arrayBuffer());
    assert.equal(xlsxBytes.length, Number(xlsx.headers.get("content-length")));
    const cells = await readSheet(xlsxBytes);
    assert.equal(cells[0].length, 14);
    assert.deepEqual(cells.slice(1).map(current => current[0]), [first, second].sort());
    assert.equal(cells[1][6], 80);
    assert.equal(cells[1][10].toISOString(), "2026-12-04T16:30:00.000Z");
    assert.equal(cells[1][13], "https://example.test/apply");

    const suspiciousTitle = '\t  =1+2, "fixture export"';
    await row(owned, suspiciousTitle);
    const literalQuery = { q: "fixture export" };
    assert.match(await (await exportRows({ format: "csv", ...literalQuery })).text(), /"'\t  =1\+2, ""fixture export"""/);
    const literalCells = await readSheet(Buffer.from(await (await exportRows({ format: "xlsx", ...literalQuery })).arrayBuffer()),
      { trim: false });
    assert.equal(literalCells[1][2], suspiciousTitle);
    const emptyCsv = await exportRows({ format: "csv", ...literalQuery }, "ey.b.c");
    assert.equal(await emptyCsv.text(), `${csvLines[0]}\r\n`);
    const emptyXlsx = await exportRows({ format: "xlsx", ...literalQuery }, "ey.b.c");
    assert.deepEqual(await readSheet(Buffer.from(await emptyXlsx.arrayBuffer())), [cells[0]]);

    await admin.query(`with roles as (
      insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      select $1,'bulk export','intern '||n,'Bulk Export','Intern '||n,now(),now() from generate_series(1,10001) n returning *
    ), sources as (
      insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,description,
        application_method,portal_url,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      select user_id,id,'linkedin','fixture',id::text,company,title,'Export fixture','external_portal',
        'https://example.test/apply','{}',$4,now(),now(),'open' from roles returning id,opportunity_id
    ) insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,cv_version_id,selected_source_id,
      rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,derived_status)
      select r.user_id,r.id,r.company_normalized,r.role_normalized,$2,1,$3,s.id,'{}','{}','{}','fixture',
        case when r.role_normalized='intern 10001' then 79 else 80 end,'portal_ready','prospect'
      from roles r join sources s on s.opportunity_id=r.id`, [owner, owned.rule, owned.cv, hash]);
    for (const format of ["csv", "xlsx"]) {
      const started = performance.now();
      const rejected = await exportRows({ format, q: "bulk export" });
      assert.equal(rejected.status, 422);
      assert.equal(rejected.headers.get("content-disposition"), null);
      assert.equal((await rejected.json()).error.code, "export_limit_exceeded");
      fixture.diagnostic(`${format.toUpperCase()} overflow rejected in ${Math.round(performance.now() - started)} ms`);
    }
    const started = performance.now();
    const atLimit = await exportRows({ format: "xlsx", q: "bulk export", min_score: "80" });
    assert.equal(atLimit.status, 200);
    const bytes = Buffer.from(await atLimit.arrayBuffer());
    fixture.diagnostic(`10,000-row XLSX received in ${Math.round(performance.now() - started)} ms`);
    assert.equal((await readSheet(bytes)).length, 10_001);
  });
});
