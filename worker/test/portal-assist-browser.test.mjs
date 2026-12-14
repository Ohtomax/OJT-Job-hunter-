import assert from "node:assert/strict";
import { test } from "node:test";
import { portalFixture } from "@ojt-job-hunter/domain";
import { openMacBrowser } from "../dist/adapters/mac-browser.js";
import { openPortalFixture, portalFixtureMarkup } from "../dist/adapters/portal-fixture.js";

const browser = process.env.OJT_FIXTURE_BROWSER;
const options = { skip: process.platform !== "darwin" || !browser };
const launch = () => openMacBrowser("visible", browser);

test("visible portal fixture fills only the reviewed answer and closes on expiry", options, async t => {
  const stop = new AbortController();
  const portal = await openPortalFixture(stop.signal, { launch });
  assert.equal(portal.ready, true);
  t.after(() => portal.close());
  const field = portal.page.getByRole("textbox", { name: portalFixture.question });
  assert.equal(await field.inputValue(), "");
  const connections = [];
  portal.page.on("request", request => connections.push(request.url()));
  await portal.fill(portalFixture.options[0]);
  assert.equal(await field.inputValue(), portalFixture.options[0]);
  await field.fill("A candidate can edit after handoff");
  assert.equal(await field.inputValue(), "A candidate can edit after handoff");
  assert.deepEqual(connections, []);
  assert.equal(await portal.page.locator('input[type="file"], button[type="submit"]').count(), 0);
  const closed = portal.page.waitForEvent("close");
  stop.abort(new DOMException("Fixture review expired", "TimeoutError"));
  await closed;
  await portal.close();
  const expiry = AbortSignal.timeout(3_000);
  const expiring = await openPortalFixture(expiry, { launch: () => openMacBrowser("background", browser) });
  assert.equal(expiring.ready, true);
  try { await expiring.page.waitForEvent("close"); } finally { await expiring.close(); }
});

test("fixture refuses changed, autosaving, uploaded, declared or unfamiliar fields", options, async () => {
  const append = newField => portalFixtureMarkup.replace("</form>", newField + "</form>");
  for (const [markup, reason] of [
    [portalFixtureMarkup.replace(portalFixture.formVersion, "new-layout"), "form_changed"],
    [portalFixtureMarkup.replace('data-autosave="off"', 'data-autosave="on"'), "autosave_unverified"],
    [append('<input type="file">'), "upload_required"],
    [append('<input type="checkbox">'), "declaration_required"],
    [append('<input type="password">'), "login_required"],
    [append('<label>Unexpected question<input></label>'), "unknown_field"],
    [append('<script src="https://outside.example.test/autosave"></script>'), "autosave_unverified"],
  ]) {
    const result = await openPortalFixture(AbortSignal.timeout(10_000), { markup, launch: () => openMacBrowser("background", browser) });
    if (result.ready) await result.close();
    assert.deepEqual(result, { ready: false, reason });
  }
});
