import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("a candidate signs in, activates a parsed CV, returns from Google consent, and signs out cleanly", browserOptions, async context => {
  let uploads = 0, profile, cv, polls = 0, connected = false, authBefore, authAfter, cookieReturned = false;
  const { page, origin, signIn } = await startBrowserFixture(context, async ({ route, request, path, user, reply }) => {
    if (!user) return reply({ error: { message: "Unauthorized fixture request" } }, 401);
    if (path === "/profile") {
      if (profile?.user_id !== user.id) profile = fixtureProfile(user);
      if (request.method() === "PATCH") profile = { ...profile, ...request.postDataJSON(), version: profile.version + 1 };
      return reply(profile);
    }
    if (path === "/cvs" && request.method() === "POST") {
      uploads++;
      const multipart = request.postData();
      const id = multipart.match(/name="cv_id"\r\n\r\n([0-9a-f-]+)/)?.[1];
      if (!id || !multipart.includes("filename=\"fixture-cv.pdf\"")) return reply({ error: { message: "Incorrect multipart request" } }, 422);
      cv = { id, filename: "fixture-cv.pdf", status: "uploaded", failure_code: null, is_active: false, created_at: "2026-12-05T00:00Z" };
      return reply(cv, 202);
    }
    if (path === "/cvs") {
      if (!cv || user.email.startsWith("second")) return reply({ items: [], next_cursor: null });
      cv.status = ["uploaded", "processing", "ready"][Math.min(polls++, 2)];
      return reply({ items: [cv], next_cursor: null });
    }
    if (cv && path === `/cvs/${cv.id}/activate`) {
      const attempted = request.postDataJSON();
      if (cv.status !== "ready" || attempted.expected_version !== profile.version) return reply({ error: { message: "Version conflict" } }, 409);
      cv.is_active = true;
      profile = { ...profile, active_cv_version_id: cv.id, version: profile.version + 1 };
      return reply(profile);
    }
    if (path === "/gmail/connect") {
      authBefore = user.id;
      return reply({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic" }, 200,
        { "Set-Cookie": "synthetic_gmail_binding=fixture; HttpOnly; SameSite=Lax; Path=/api/v1/gmail/callback" });
    }
    if (path === "/gmail/connection") {
      if (request.method() === "DELETE") { connected = false; return route.fulfill({ status: 204 }); }
      if (connected) authAfter = user.id;
      return reply({ status: connected ? "connected" : "disconnected", mailbox_email: connected ? "mailbox@example.test" : null,
        connected_at: null, last_sync_at: null });
    }
    return reply({ error: { message: "Fixture endpoint not found" } }, 404);
  }, (request, response, next) => {
    if (!request.url.startsWith("/api/v1/gmail/callback?")) { next(); return; }
    cookieReturned = request.headers.cookie?.includes("synthetic_gmail_binding=fixture") ?? false;
    connected = cookieReturned;
    response.writeHead(303, { location: `/settings/connections?gmail=${connected ? "connected" : "failed"}` }).end();
  });
  await page.route("https://accounts.google.com/o/oauth2/v2/auth?**", route => route.fulfill({ status: 303,
    headers: { location: `${origin}/api/v1/gmail/callback?code=synthetic&state=synthetic` } }));

  await signIn();
  await page.getByLabel("Full name").fill("Updated Candidate");
  await page.getByRole("button", { name: "Save profile" }).click();
  await page.getByText("Profile saved.").waitFor();
  await page.getByLabel("CV file").setInputFiles({ name: "fixture-cv.pdf", mimeType: "application/pdf", buffer: Buffer.from("synthetic") });
  await page.getByRole("button", { name: "Upload CV" }).click();
  await page.getByText("Queued for parsing", { exact: true }).waitFor();
  await page.getByText("Processing", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Use fixture-cv.pdf as active CV" }).click();
  await page.getByText("Ready · Active CV", { exact: true }).waitFor();
  assert.equal(uploads, 1);

  await page.getByRole("link", { name: "Gmail", exact: true }).click();
  await page.getByRole("button", { name: "Connect Gmail" }).click();
  await page.getByText("Gmail connected.", { exact: true }).waitFor().catch(async error => {
    context.diagnostic(`${page.url()} · ${await page.locator("body").innerText()} · binding returned: ${cookieReturned}`);
    throw error;
  });
  assert.equal(new URL(page.url()).pathname, "/settings/connections");
  assert.equal(new URL(page.url()).search, "");
  assert.equal(authBefore, authAfter);
  assert.equal(cookieReturned, true);
  await page.getByText("mailbox@example.test", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Disconnect Gmail" }).click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await page.getByText("Gmail disconnected.", { exact: false }).waitFor();

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("**/sign-in");
  await page.goto("/settings/connections");
  await page.waitForURL("**/sign-in");
  await signIn("second@example.test");
  await page.getByText("Upload a CV to start matching roles.", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Full name").inputValue(), "Second Candidate");
  assert.equal(await page.getByText("fixture-cv.pdf", { exact: true }).count(), 0);
});
