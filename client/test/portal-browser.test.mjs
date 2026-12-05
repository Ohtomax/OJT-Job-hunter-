import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("keyboard-only portal copy and navigation leave the application untouched until confirmed", browserOptions, async context => {
  const id = randomUUID(), sourceId = randomUUID();
  const portalUrl = "https://board.example.test/apply";
  let application = { id, version: 4, company: "Portal Labs", role: "QA Intern", match_score: 89, workflow_state: "portal_ready" };
  const draft = { selected_source_id: sourceId, cover_letter: "Dear team,\nI built a test suite.", answers: [
    { question: "When are you available?", answer: "Tuesday at 10:00" },
    { question: "Do you have a portfolio?", answer: "https://portfolio.example.test/" },
    { question: "Can you relocate?", answer: null },
  ] };
  const confirmations = [];
  const { page, signIn, origin } = await startBrowserFixture(context, ({ user, path, request, url, reply }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/applications") return reply({ items: [application].filter(row => row.workflow_state === url.searchParams.get("workflow_state")), next_cursor: null });
    if (path === `/applications/${id}`) return reply({ application, draft,
      sources: [{ id: sourceId, method: "external_portal", platform: "jobstreet", portal_url: portalUrl }] });
    if (path === `/applications/${id}/portal-submission`) {
      confirmations.push(request.postDataJSON());
      if (application.workflow_state !== "portal_ready") return reply({}, 409);
      application = { ...application, version: 5, workflow_state: "portal_submitted", status: "applied", applied_at: "2026-12-05T09:00:00Z" };
      return reply(application);
    }
    return reply({}, 404);
  });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.context().route(portalUrl, route => route.fulfill({ contentType: "text/html", body: "<h1>Employer portal fixture</h1>" }));

  async function tabTo(target) {
    await target.waitFor();
    for (let press = 0; press < 30; press++) {
      if (await target.evaluate(element => element === document.activeElement)) return;
      await page.keyboard.press("Tab");
    }
    assert.fail(`The keyboard could not reach ${await target.innerText()}`);
  }
  async function activate(target) { await tabTo(target); await page.keyboard.press("Enter"); }

  await signIn();
  await activate(page.getByRole("link", { name: "Portal", exact: true }));
  await activate(page.getByRole("button", { name: /Portal Labs/ }));
  const popup = page.waitForEvent("popup");
  await activate(page.getByRole("link", { name: "Open application portal" }));
  const opened = await popup;
  await opened.getByRole("heading", { name: "Employer portal fixture" }).waitFor();
  await opened.close();
  await page.bringToFront();
  async function copy(label, expected) {
    await activate(page.getByRole("button", { name: `Copy ${label}`, exact: true }));
    const actual = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(actual.replaceAll("\r\n", "\n"), expected);
  }
  await copy("cover letter", draft.cover_letter);
  await copy(draft.answers[0].question, draft.answers[0].answer);
  await copy(draft.answers[1].question, draft.answers[1].answer);
  await page.getByText("Answer this question in the portal.", { exact: true }).waitFor();
  assert.equal(application.workflow_state, "portal_ready");
  assert.equal(confirmations.length, 0);

  await activate(page.getByRole("button", { name: "Mark submitted" }));
  assert.equal(confirmations.length, 0);
  await activate(page.getByRole("button", { name: "Confirm submission" }));
  await page.getByText("Submission recorded", { exact: false }).waitFor();
  assert.equal(await page.locator("time").getAttribute("datetime"), application.applied_at);
  assert.deepEqual(confirmations, [{ expected_version: 4 }]);
  await page.getByText("No portal applications are waiting for submission.", { exact: true }).waitFor();
});
