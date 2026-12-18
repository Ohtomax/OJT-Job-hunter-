import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";

// A toolbar popup is a separate CDP target, outside Playwright's tab list.
async function openPopup(client, id, page) {
  await page.bringToFront();
  const targets = async () => (await client.send("Target.getTargets", { filter: [{}] })).targetInfos;
  const tab = (await targets()).find(t => t.type === "tab" && t.url === page.url());
  await client.send("Extensions.triggerAction", { id, targetId: tab.targetId });
  let popup;
  for (let i = 0; !popup && i < 60; i++) {
    await wait(50);
    popup = (await targets()).find(t => t.type === "page" && t.url === "chrome-extension://" + id + "/popup.html");
  }
  assert.ok(popup, "Chrome did not open the extension popup");
  const { sessionId } = await client.send("Target.attachToTarget", { targetId: popup.targetId });
  let seq = 0;
  async function evaluate(expression) {
    const number = ++seq;
    const reply = new Promise((resolve, reject) => {
      function receive(event) {
        if (event.sessionId !== sessionId) return;
        const message = JSON.parse(event.message);
        if (message.id !== number) return;
        client.off("Target.receivedMessageFromTarget", receive);
        if (message.result?.exceptionDetails || message.error) reject(new Error("Popup evaluation failed"));
        else resolve(message.result.result.value);
      }
      client.on("Target.receivedMessageFromTarget", receive);
    });
    await client.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({
      id: number, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true },
    }) });
    return reply;
  }
  const status = "document.getElementById('status')?.textContent";
  for (let i = 0; i < 60; i++) {
    const notice = await evaluate(status);
    if (notice && !notice.startsWith("Checking")) break;
    await wait(50);
  }
  return {
    evaluate,
    async click(name) {
      const element = "document.getElementById('" + name + "')";
      assert.equal(await evaluate(element + ".hidden"), false, await evaluate(status));
      return evaluate(element + ".onclick().then(() => " + status + ")");
    },
    close: () => client.send("Target.closeTarget", { targetId: popup.targetId }),
  };
}

test("unpacked Chrome popup links two explicit tabs, releases one draft and stops on expiry", {
  skip: !process.env.OJT_EXTENSION_FIXTURE, timeout: 30_000,
}, async t => {
  // Separate disposable Chrome for Testing profile. No access to the user's browser.
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    chromiumSandbox: true, ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"] });
  t.after(() => context.close());
  const client = await context.browser().newBrowserCDPSession();
  const { id } = await client.send("Extensions.loadUnpacked", {
    path: fileURLToPath(new URL("../../extensions/job-assistant", import.meta.url)),
  });
  const local = "http://127.0.0.1:9123/job-search";
  const url = "https://ph.jobstreet.com/job/123";
  const match = "a1234567-89ab-4cde-8123-456789abcdef";
  let available = true;
  await context.route(/^https?:/, route => {
    const href = route.request().url();
    if (href === "http://127.0.0.1:9123/api/v1/discovery/job-letters/"+match) {
      return route.fulfill({ status:available ? 200 : 404,
        json:{ id:match, url, revision:"a".repeat(64), letter:"Prepared letter",valid_until:new Date(Date.now()+120000).toISOString() } });
    }
    if (href !== local && href !== url) return route.abort();
    return route.fulfill({ contentType: "text/html", body: href === local ?
      '<details id="selected-job-assistant"></details>' :
      '<h1 data-automation="job-detail-title">Developer</h1><p data-automation="advertiser-name">Studio</p>' +
      '<p data-automation="jobAdDetails">React developer needed for a part-time role.</p>' +
      '<form data-autosave="off"><label>Cover letter<textarea></textarea></label></form>' });
  });
  const workspace = context.pages()[0];
  await workspace.goto(local);
  await workspace.evaluate(() => document.querySelector("details").addEventListener("job-hunter-posting", event => {
    window.received = JSON.parse(event.detail);
    event.preventDefault();
  }));
  const initial = await openPopup(client, id, workspace);
  const manifest = await initial.evaluate("chrome.runtime.getManifest()");
  assert.deepEqual(manifest.permissions.sort(), ["activeTab", "scripting", "storage"]);
  for (const key of ["background","host_permissions","content_scripts"]) assert.equal(manifest[key], undefined);
  assert.match(await initial.click("link"), /Linked for ten/);
  const saved = await initial.evaluate("chrome.storage.session.get(null)");
  assert.deepEqual(Object.keys(saved), ["workspace"]);
  assert.deepEqual(Object.keys(saved.workspace).sort(), ["documentId", "tabId", "until"]);
  await initial.close();
  const job = await context.newPage();
  await job.goto(url);
  const popup = await openPopup(client, id, job);
  assert.match(await popup.click("send"), /Posting sent/);
  assert.equal(await workspace.evaluate(() => window.received.url), url);
  assert.match(await popup.click("load"), /Approve the letter/);
  await workspace.evaluate(() => {
    const packet = document.createElement("section");
    packet.dataset.job = window.received.url;
    packet.dataset.until = String(Date.now() + 600000);
    packet.innerHTML = '<textarea data-approved-letter readonly>Test letter</textarea>';
    document.querySelector("details").append(packet);
  });
  assert.match(await popup.click("load"), /Check your letter/);
  assert.equal(await job.locator("textarea").inputValue(), "");
  assert.match(await popup.click("fill"), /Letter inserted/);
  assert.equal(await job.locator("textarea").inputValue(), "Test letter");
  await workspace.evaluate(() => { document.querySelector("section").dataset.until = "0"; });
  assert.match(await popup.click("load"), /Approve the letter/);
  await workspace.evaluate(({url,match}) => {
    document.querySelector("section").remove();
    const packet = document.createElement("section");
    packet.id = "prepared-job-assistant";
    Object.assign(packet.dataset,{ job:url, match, revision:"a".repeat(64), until:String(Date.now()+120000) });
    packet.innerHTML = '<textarea data-approved-letter readonly>Prepared letter</textarea>';
    document.body.append(packet);
  },{url,match});
  assert.match(await popup.click("load"), /Check your letter/);
  assert.equal(await popup.evaluate("document.getElementById('letter').value"),"Prepared letter");
  available = false;
  assert.match(await popup.click("load"), /Approve the letter/);
  await popup.click("unlink");
  assert.deepEqual(await popup.evaluate("chrome.storage.session.get(null)"), {});
});
