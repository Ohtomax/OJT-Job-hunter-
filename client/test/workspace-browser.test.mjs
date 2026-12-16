import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("workspace navigation adapts to mobile and restores keyboard focus", browserOptions, async context => {
  const { page } = await startBrowserFixture(context, ({ path, reply }) => {
    if (path === "/profile") return reply({ user_id: "local", time_zone: "Asia/Manila", daily_email_cap: 5, version: 1 });
    return reply({ items: [], next_cursor: null });
  }, undefined, { local: true });
  await page.goto("/profile");
  const navigation = page.getByRole("navigation", { name: "Workspace" });
  await navigation.waitFor();
  assert.equal(await navigation.getByRole("link").count(), 13);
  assert.equal(await navigation.getByRole("link", { name: "AI job search" }).getAttribute("href"), "/job-search");
  assert.ok((await navigation.boundingBox()).width < 320);
  await page.getByRole("button", { name: "Collapse sidebar" }).press("Enter");
  assert.equal(await navigation.getByRole("link", { name: "Profile & CV" }).getAttribute("aria-current"), "page");
  await page.getByRole("button", { name: "Expand sidebar" }).press("Enter");
  await page.getByLabel("Full name").fill("Unsaved example");
  await page.setViewportSize({ width: 390, height: 800 });
  const menu = page.getByRole("button", { name: "Open navigation" });
  await menu.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Workspace navigation" });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await menu.evaluate(element => document.activeElement === element));
  assert.equal(await page.getByLabel("Full name").inputValue(), "Unsaved example");
  await menu.press("Enter");
  await navigation.getByRole("link", { name: "OJT Documents" }).press("Enter");
  await page.getByRole("heading", { name: "OJT Documents" }).waitFor();
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await menu.press("Enter");
  await page.setViewportSize({ width: 1280, height: 800 });
  await dialog.waitFor({ state: "hidden" });
  await navigation.getByRole("link", { name: "Profile & CV" }).press("Enter");
  await page.getByLabel("Full name").waitFor();
});
