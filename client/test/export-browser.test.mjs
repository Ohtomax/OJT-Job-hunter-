import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readSheet } from "read-excel-file/node";
import writeExcelFile from "write-excel-file/node";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("tracker downloads preserve active filters and discard incomplete transfer bytes", browserOptions, async context => {
  const first = { id: randomUUID(), company: "Alpha Fixture", role: "Platform Intern", version: 1, platforms: ["linkedin"], workflow_state: "queued",
    due: "none", applied_at: null, status: "prospect", match_score: 89, created_at: "2026-12-05T00:00:00Z" };
  const second = { ...first, id: randomUUID(), company: "Zeta Fixture" };
  const values = [["Company", "Role", "Score"], ...[first, second].map(row => [row.company, row.role, row.match_score])];
  const csv = Buffer.from(`${values.map(row => row.join(",")).join("\r\n")}\r\n`);
  const workbook = await writeExcelFile(values).toBuffer();
  const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const exportRequests = [];
  let breakCsv = true, closedEarly = false;
  const { page, signIn } = await startBrowserFixture(context, ({ path, url, user, reply, route }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/applications") {
      const continuation = url.searchParams.has("cursor");
      return reply({ items: continuation ? [second] : [first], next_cursor: continuation ? null : "next" });
    }
    if (path === "/exports/applications") {
      exportRequests.push(Object.fromEntries(url.searchParams));
      if (url.searchParams.get("q") === "wide") return reply({ error: { code: "export_limit_exceeded", message: "Too many rows." } }, 422);
      const format = url.searchParams.get("format");
      if (format === "csv" && breakCsv) { breakCsv = false; return route.continue(); }
      const body = format === "csv" ? csv : workbook;
      return route.fulfill({ headers: { "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : xlsxType,
        "Content-Length": String(body.length), "Content-Disposition": `attachment; filename=applications.${format}` }, body });
    }
    return reply({}, 404);
  }, (request, response, next) => {
    if (!request.url.startsWith("/api/v1/exports/applications?")) { next(); return; }
    response.writeHead(200, { "Content-Type": "text/csv; charset=utf-8", "Content-Length": csv.length });
    response.flushHeaders();
    response.write(csv.subarray(0, 15));
    setTimeout(() => { closedEarly = true; response.destroy(); }, 50);
  });
  let downloadCount = 0;
  page.on("download", () => { downloadCount++; });

  await signIn();
  await page.getByRole("link", { name: "Tracker", exact: true }).click();
  await page.getByLabel("Search company or role").fill("Fixture");
  await page.getByLabel("Platform", { exact: true }).fill("linkedin");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("button", { name: "Company", exact: true }).click();
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await page.getByRole("button", { name: /Open Zeta Fixture/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Open Alpha Fixture/ }).count(), 0);

  const xlsxDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export XLSX" }).click();
  const xlsx = await xlsxDownload;
  assert.equal(xlsx.suggestedFilename(), "applications.xlsx");
  assert.deepEqual(await readSheet(await xlsx.path()), values);
  const selection = { q: "Fixture", platform: "linkedin", sort: "company", direction: "asc" };
  assert.deepEqual(exportRequests[0], { ...selection, format: "xlsx" });

  await page.getByRole("button", { name: "Export CSV" }).click();
  await page.getByText("The download was interrupted. Retry to generate a fresh export.", { exact: true }).waitFor();
  assert.equal(closedEarly, true);
  assert.equal(await page.getByText("CSV download started.", { exact: true }).count(), 0);
  assert.equal(downloadCount, 1);
  const csvDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const completed = await csvDownload;
  assert.equal(completed.suggestedFilename(), "applications.csv");
  assert.deepEqual(await readFile(await completed.path()), csv);
  assert.deepEqual(exportRequests.slice(1, 3), [{ ...selection, format: "csv" }, { ...selection, format: "csv" }]);

  await page.getByLabel("Search company or role").fill("wide");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("button", { name: "Export XLSX" }).click();
  await page.getByText("Narrow your filters to export at most 10,000 applications.", { exact: true }).waitFor();
  assert.equal(downloadCount, 2);
  assert.equal(exportRequests[3].q, "wide");
});
