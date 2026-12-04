import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";

const fixture = {
  WEB_ORIGIN: "http://localhost:5173",
  API_PUBLIC_ORIGIN: "http://localhost:3000",
  SUPABASE_JWT_AUDIENCE: "authenticated",
  SUPABASE_URL: "https://project.example.test",
  SUPABASE_PUBLISHABLE_KEY: "synthetic-public-value",
  STORAGE_IDENTITY_SECRET_REF: "synthetic-storage-ref",
  DATABASE_URL: "postgresql://fixture:synthetic-password@localhost/fixture?sslmode=verify-full",
  DATABASE_CA_FILE: "README.md",
  REDIS_URL: "redis://localhost:6379",
  INTEGRATION_MODE: "fixture",
};

function check(target, env) {
  const result = spawnSync(process.execPath, ["scripts/check-config.mjs", target], {
    env,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

test("client accepts same-origin and local API base URLs", () => {
  for (const apiBase of ["/api/v1", "http://localhost:3000/api/v1"]) {
    const result = check("client", {
      VITE_API_BASE_URL: apiBase,
      VITE_SUPABASE_URL: fixture.SUPABASE_URL,
      VITE_SUPABASE_PUBLISHABLE_KEY: fixture.SUPABASE_PUBLISHABLE_KEY,
    });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("fixture API and worker config require no live integration credentials", () => {
  for (const target of ["server", "worker"]) {
    const result = check(target, fixture);
    assert.equal(result.status, 0, result.stderr);
  }
});

test("missing values, unreadable CA paths and insecure database URLs are redacted", () => {
  const result = check("server", {
    ...fixture,
    DATABASE_URL: fixture.DATABASE_URL.replace("verify-full", "disable"),
    DATABASE_CA_FILE: "nonexistent-synthetic-ca.crt",
    SUPABASE_PUBLISHABLE_KEY: "",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DATABASE_URL is missing or invalid/);
  assert.match(result.stderr, /DATABASE_CA_FILE must point to a readable database CA file/);
  assert.match(result.stderr, /SUPABASE_PUBLISHABLE_KEY is missing or invalid/);
  assert.doesNotMatch(result.stderr, /synthetic-password|nonexistent-synthetic-ca/);
});

test("sandbox senders require valid recipient allowlists and Gmail configuration", () => {
  const result = check("worker", {
    ...fixture,
    INTEGRATION_MODE: "sandbox",
    TEST_RECIPIENT_ALLOWLIST: "valid@example.test,invalid",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TEST_RECIPIENT_ALLOWLIST is missing or invalid/);
  assert.match(result.stderr, /GOOGLE_CLIENT_SECRET is missing or invalid/);
  assert.match(result.stderr, /MODEL_ENDPOINT is missing or invalid/);
});

test("migration setup has independent database and CA requirements", () => {
  const result = check("migration", {
    MIGRATION_DATABASE_URL: fixture.DATABASE_URL,
    DATABASE_CA_FILE: fixture.DATABASE_CA_FILE,
  });
  assert.equal(result.status, 0, result.stderr);
});
