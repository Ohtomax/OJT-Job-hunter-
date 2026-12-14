import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";

export const browserOptions = { skip: !process.env.OJT_FIXTURE_BROWSER, timeout: 60_000 };

export async function startBrowserFixture(test, api, middleware, { local = false } = {}) {
  const cacheDir = await mkdtemp(join(tmpdir(), "ojt-vite-test-"));
  let server;
  test.after(async () => {
    await server?.close();
    await rm(cacheDir, { recursive: true, force: true });
  });
  server = await createServer({
    cacheDir,
    root: fileURLToPath(new URL("../", import.meta.url)), configFile: false, envDir: false,
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
    plugins: middleware ? [{ name: "fixture-http", configureServer(vite) { vite.middlewares.use(middleware); } }] : [],
    define: {
      "import.meta.env.VITE_WORKSPACE_MODE": JSON.stringify(local ? "local" : ""),
      "import.meta.env.VITE_SUPABASE_URL": "window.location.origin",
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("synthetic-test-publishable-key"),
      "import.meta.env.VITE_API_BASE_URL": "window.location.origin + '/api/v1'",
    },
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.OJT_FIXTURE_BROWSER, headless: true });
  test.after(() => browser.close());
  const page = await browser.newPage({ baseURL: origin, serviceWorkers: "block" });
  page.setDefaultTimeout(8_000);
  const accounts = new Map();
  const tokens = new Map();
  await page.route("**/auth/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/auth/v1/logout") return route.fulfill({ status: 204 });
    if (path !== "/auth/v1/token") return route.fulfill({ status: 404, json: { message: "Fixture auth endpoint not found" } });
    const { email } = route.request().postDataJSON();
    const user = accounts.get(email) ?? { id: randomUUID(), email, role: "authenticated", app_metadata: {}, user_metadata: {} };
    accounts.set(email, user);
    const claims = Buffer.from(JSON.stringify({ sub: user.id, exp: Math.floor(Date.now() / 1_000) + 3600 })).toString("base64url");
    const access_token = `eyJhbGciOiJIUzI1NiJ9.${claims}.c3ludGhldGlj`;
    tokens.set(access_token, user);
    return route.fulfill({ json: { access_token, refresh_token: "synthetic-refresh", token_type: "bearer", expires_in: 3600, user } });
  });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const user = tokens.get(request.headers().authorization?.replace(/^Bearer /, ""));
    const reply = (data, status = 200, headers) => route.fulfill({ status, json: data, headers });
    return api({ route, request, url, path: url.pathname.slice("/api/v1".length), user, origin, reply });
  });

  async function signIn(email = "candidate@example.test") {
    await page.goto("/sign-in");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill("Synthetic-fixture-password-123");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL("**/profile");
  }

  return { page, origin, signIn };
}

export function fixtureProfile(user) {
  return { user_id: user.id, full_name: user.email.startsWith("second") ? "Second Candidate" : "Fixture Candidate",
    time_zone: "Asia/Manila", daily_email_cap: 10, active_cv_version_id: null, version: 1 };
}
