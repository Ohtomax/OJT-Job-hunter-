import { portalFixture } from "@ojt-job-hunter/domain";
import { openMacBrowser } from "./mac-browser.js";

export const portalFixtureMarkup = `<!doctype html><html lang="en"><head><title>Portal review fixture</title></head>
  <body><h1>Frontend Intern · Portal test form</h1><p>This is a local simulation. You can review or edit the displayed answer.</p>
  <form data-form-version="${portalFixture.formVersion}" data-autosave="off">
    <label for="${portalFixture.field}">${portalFixture.question}</label>
    <textarea id="${portalFixture.field}" name="${portalFixture.field}" rows="3" cols="45" autocomplete="off"></textarea>
  </form></body></html>`;

export async function openPortalFixture(signal: AbortSignal, {
  markup = portalFixtureMarkup,
  launch = () => openMacBrowser("visible", process.env.OJT_DISCOVERY_BROWSER_PATH || undefined),
} = {}) {
  signal.throwIfAborted();
  const { browser, close } = await launch();
  const abort = () => void close().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    const page = await context.newPage();
    let opened = false;
    context.on("page", extra => { if (extra !== page) void extra.close().catch(() => {}); });
    await context.routeWebSocket("**/*", socket => socket.close({ code: 1008 }));
    await context.route("**/*", route => {
      const request = route.request();
      if (opened || signal.aborted || request.url() !== portalFixture.url || request.method() !== "GET"
          || !request.isNavigationRequest() || request.frame() !== page.mainFrame()) return route.abort();
      opened = true;
      return route.fulfill({ status: 200, contentType: "text/html", body: markup, headers: {
        "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      } });
    });
    await page.goto(portalFixture.url, { waitUntil: "domcontentloaded", timeout: 10_000 });
    page.on("framenavigated", abort);
    const formIssue = await page.evaluate(spec => {
      if (location.href !== spec.url) return "form_changed";
      const forms = document.querySelectorAll("form");
      const form = forms[0];
      if (forms.length !== 1 || form.dataset.formVersion !== spec.formVersion) return "form_changed";
      if (form.dataset.autosave !== "off" || form.hasAttribute("action") || form.hasAttribute("target")
          || document.querySelector("script, iframe, [oninput], [onchange], [onsubmit], meta[http-equiv]")) return "autosave_unverified";
      if (document.querySelector('input[type="file"]')) return "upload_required";
      if (document.querySelector('input[type="checkbox"], input[type="radio"]')) return "declaration_required";
      if (document.querySelector('input[type="password"]')) return "login_required";
      const controls = document.querySelectorAll("input, select, textarea, button, [contenteditable]");
      const field = controls[0];
      const label = document.querySelector(`label[for="${spec.field}"]`);
      if (controls.length !== 1 || !(field instanceof HTMLTextAreaElement) || !form.contains(field)
          || field.id !== spec.field || field.name !== spec.field || field.disabled || field.readOnly
          || field.value !== "" || label?.textContent?.trim() !== spec.question) return "unknown_field";
      return null;
    }, portalFixture);
    if (formIssue) {
      signal.removeEventListener("abort", abort);
      await close();
      return { ready: false, reason: formIssue } as const;
    }

    return {
      ready: true,
      page,
      async fill(value: typeof portalFixture.options[number]) {
        signal.throwIfAborted();
        if (!portalFixture.options.includes(value) || page.url() !== portalFixture.url) throw new Error("Invalid fixture field.");
        const field = page.locator(`textarea[name="${portalFixture.field}"]`);
        if (await field.inputValue({ timeout: 3_000 }) !== "") throw new Error("The fixture answer changed.");
        await field.fill(value, { timeout: 3_000 });
      },
      async close() {
        signal.removeEventListener("abort", abort);
        await close();
      },
    } as const;
  } catch (error) {
    signal.removeEventListener("abort", abort);
    await close();
    throw error;
  }
}
