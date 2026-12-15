import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { portalFixture, qualifyOpportunity } from "@ojt-job-hunter/domain";
import { renderCareerPage } from "../dist/adapters/browser-discovery.js";
import { normalizeListings } from "../dist/adapters/discovery-feed.js";
import { employerSources } from "../dist/adapters/employer-catalog.js";
import { macBrowserPolicy, openMacBrowser } from "../dist/adapters/mac-browser.js";

const executable = process.env.OJT_FIXTURE_BROWSER;
const root = new URL("../..", import.meta.url).pathname;
const html = `<div class="postings-wrapper"></div>
  <script src="/assets/render.js"></script>
  <script src="https://unapproved.example.test/block.js"></script>`;
const script = `document.querySelector(".postings-wrapper").innerHTML = `
  + `'<div class="posting"><a class="posting-title" href="https://careers.example.test/jobs/one"><h5>Job from JavaScript</h5></a></div>';`;
const policy = {
  name: "Fixture employer", method: "browser", targets: [
    { origin: "https://careers.example.test", path: "/roles" },
    { origin: "https://careers.example.test", path: "/assets/render.js" },
  ], links: [{ origin: "https://careers.example.test", path_prefix: "/jobs" }],
};

test("the macOS profile denies workspace reads and direct network independently of Playwright", {
  skip: process.platform !== "darwin",
}, async () => {
  const run = promisify(execFile);
  const profile = macBrowserPolicy({
    temporaryRoot: "/private/tmp", installation: "/Applications/Google Chrome.app",
    workspace: root, home: process.env.HOME,
  });
  await assert.rejects(run("/usr/bin/sandbox-exec", ["-p", profile, "/bin/cat", new URL("../../README.md", import.meta.url).pathname]),
    error => /Operation not permitted/.test(error.stderr));
  // A local listening socket proves the kernel rejected the connection instead of an unreachable endpoint.
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    let connected = false;
    server.on("connection", socket => { connected = true; socket.end(); });
    await assert.rejects(run("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/curl", "--max-time", "2",
      `http://127.0.0.1:${server.address().port}`]));
    assert.equal(connected, false);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("the default confined browser turns the registered board into a cited portal match", {
  skip: process.platform !== "darwin" || !executable || !!process.env.OJT_DISCOVERY_BROWSER_PATH,
  timeout: 30_000,
}, async () => {
  await assert.rejects(openMacBrowser("background", "/missing-browser-for-fixture"),
    error => error.code === "browser_confinement_unavailable");
  const { adapter } = employerSources().find(entry => entry.policy.id === portalFixture.adapter);
  const page = await adapter.fetchPage({}, null, undefined, {
    mode: "background", attach: () => assert.fail("A background scan cannot expose a window."),
  });
  const [listing] = normalizeListings(adapter.platform, page.listings);
  assert.equal(listing.portal_url, portalFixture.url);
  assert.equal(listing.application_method, "external_portal");
  assert.equal(listing.recruiter_email, null);
  const match = qualifyOpportunity([{
    enabled: true, target_titles: ["Frontend Intern"], locations: [], work_modes: [],
    required_keywords: [], excluded_keywords: [], min_match_score: 70,
  }], [{ ...listing, is_current: true }], {
    skills: [{ name: "React", reference: "line 1" }, { name: "TypeScript", reference: "line 2" }],
    projects: [], experience: [],
  }, new Date());
  assert.equal(match?.score, 100);
  assert.deepEqual(match.evidence.distinct_requirements.map(skill => skill.cv_reference), ["line 1", "line 2"]);
});

test("sandboxed Playwright renders catalog JavaScript and blocks unapproved assets and cancelled work", {
  skip: process.platform !== "darwin" || !executable,
  timeout: 60_000,
}, async () => {
  const requested = [];
  const launch = mode => openMacBrowser(mode, executable);
  const read = async (_targets, url) => {
    requested.push(url.href);
    return url.pathname === "/roles" ? html : script;
  };
  const result = await renderCareerPage(policy, { launch, read });
  assert.equal(result[0].title, "Job from JavaScript");
  assert.equal(requested.length, 2);
  assert.ok(requested.every(url => url.startsWith("https://careers.example.test/")));

  const stop = new AbortController();
  await assert.rejects(renderCareerPage(policy, { launch, signal: stop.signal, read: async () => {
    stop.abort();
    return html;
  } }), error => error.name === "AbortError");
  assert.equal((await renderCareerPage(policy, { launch, read })).length, 1);
});

test("a visible run focuses its existing window and exposes a blocked display as a safe error", {
  skip: process.platform !== "darwin" || !executable,
  timeout: 45_000,
}, async () => {
  let opens = 0;
  let focused = false;
  let activeFocus = async () => {};
  await renderCareerPage(policy, {
    mode: "visible",
    launch: mode => {
      assert.equal(mode, "visible");
      opens += 1;
      return openMacBrowser(mode, executable);
    },
    onWindow(focus) {
      const original = activeFocus;
      activeFocus = async () => {
        await focus();
        focused = true;
        activeFocus = original;
      };
    },
    async read(_targets, url) {
      await activeFocus();
      return url.pathname === "/roles" ? html : script;
    },
  });
  assert.equal(opens, 1);
  assert.equal(focused, true);
  await assert.rejects(openMacBrowser("visible", "/missing-browser-for-fixture"),
    error => error.code === "display_unavailable");
  let active;
  await assert.rejects(renderCareerPage(policy, {
    mode: "visible",
    launch: async mode => {
      active = await openMacBrowser(mode, executable);
      return active;
    },
    async read() {
      await active.browser.contexts()[0].pages()[0].close();
      return html;
    },
  }), error => error.code === "browser_closed");
});
