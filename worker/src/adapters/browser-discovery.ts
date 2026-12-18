import { jobSearchPages, type SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { setTimeout } from "node:timers/promises";
import type { Page } from "playwright-core";
import { extractCareerListings } from "./static-careers.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { openMacBrowser } from "./mac-browser.js";
import { createSourceReader } from "./source-http.js";
import type { SourceReader } from "./employer-board.js";

type BrowserMode = "background" | "visible";
const mime: Readonly<Record<string, string>> = {
  document: "text/html", script: "application/javascript", stylesheet: "text/css",
  fetch: "application/json", xhr: "application/json",
};

type RenderOptions = {
  mode?: BrowserMode; read?: SourceReader; launch?: typeof openMacBrowser; signal?: AbortSignal;
  onWindow?: (focus: () => Promise<void>) => void;
};

export function renderCareerPage(policy: SourcePolicy, options: RenderOptions = {}) {
  return renderPage(policy, options, async page => {
    await page.locator(".postings-wrapper .posting, .postings-wrapper .no-openings").first()
      .waitFor({ state: "attached", timeout: 15_000 });
    const rendered = await page.locator(".postings-wrapper").evaluate(node => node.outerHTML.slice(0, 2_097_153));
    return extractCareerListings(policy, rendered);
  });
}

export async function renderPage<T>(policy: SourcePolicy, {
  mode = "background", read = createSourceReader(), launch = openMacBrowser, signal, onWindow,
}: RenderOptions, extract: (page: Page) => Promise<T>) {
  if (policy.method !== "browser" || !policy.targets.length) throw new DiscoveryFeedError("source_destination_denied", null);
  const target = policy.targets[0];
  const search = jobSearchPages.find(entry => entry.id === policy.id);
  const endpoint = new URL(search?.index ?? target.path, target.origin);
  if (endpoint.origin !== target.origin || endpoint.pathname !== target.path) {
    throw new DiscoveryFeedError("source_destination_denied", null);
  }
  const deadline = AbortSignal.timeout(45_000);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  const { browser, close } = await launch(mode);
  const abort = () => void close().catch(() => {});
  stop.addEventListener("abort", abort, { once: true });
  let requests = 0;
  let documentRequested = false;
  let browserPage: Page | undefined;
  let notifyClosed: () => void = () => {};
  const closed = new Promise<void>(resolve => { notifyClosed = resolve; });
  let sourceError: unknown;
  try {
    stop.throwIfAborted();
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block", javaScriptEnabled: !search });
    const page = await context.newPage();
    browserPage = page;
    page.on("close", notifyClosed);
    if (mode === "visible") onWindow?.(() => page.bringToFront());
    context.on("page", opened => { if (opened !== page) void opened.close().catch(() => {}); });
    await context.routeWebSocket("**/*", socket => socket.close({ code: 1008 }));
    await context.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const type = mime[request.resourceType()];
      const leadPage = policy.module === "freelancer" || policy.module === "facebook";
      const permitted = search ? request.isNavigationRequest() && url.href === endpoint.href
        : (!leadPage || request.isNavigationRequest()) && !url.search;
      const valid = permitted && request.method() === "GET" && type
        && policy.targets.some(target => target.origin === url.origin && target.path === url.pathname);
      if (!valid || (request.isNavigationRequest() && (documentRequested || url.href !== endpoint.href))
          || ++requests > 20 || stop.aborted) {
        await route.abort();
        return;
      }
      if (request.isNavigationRequest()) documentRequested = true;
      try {
        const body = await read(policy.targets, url, type, stop);
        await route.fulfill({ status: 200, contentType: type, body });
      } catch (error) {
        sourceError ??= error;
        await route.abort().catch(() => {});
      }
    });
    await page.goto(endpoint.href, { waitUntil: "domcontentloaded", timeout: 15_000 });
    if (!search && await page.locator('input[type="password"]').count()) throw new DiscoveryFeedError("browser_login_required", null);
    const result = await extract(page);
    if (sourceError) throw sourceError;
    stop.throwIfAborted();
    return result;
  } catch (error) {
    if (stop.aborted) stop.throwIfAborted();
    if (sourceError instanceof DiscoveryFeedError) throw sourceError;
    if (search && sourceError) throw new DiscoveryFeedError("provider_unavailable", 60);
    // Navigation can reject before Playwright delivers the close event.
    if (mode === "visible") await Promise.race([closed, setTimeout(150)]);
    if (browserPage?.isClosed() || !browser.isConnected()) throw new DiscoveryFeedError("browser_closed", null);
    if (error instanceof DiscoveryFeedError) throw error;
    if (search && error instanceof Error && error.name === "TimeoutError") throw new DiscoveryFeedError("provider_timeout", 60);
    throw new DiscoveryFeedError(search ? "browser_navigation_failed" : "browser_layout_unavailable", null);
  } finally {
    stop.removeEventListener("abort", abort);
    await close();
  }
}
