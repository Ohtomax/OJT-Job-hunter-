import { accessSync, constants, statSync } from "node:fs";
import { z } from "zod";

const required = z.string().trim().min(1);
const webUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
const origin = webUrl.refine((value) => new URL(value).pathname === "/");
const databaseUrl = z.url({ protocol: /^postgres(?:ql)?$/ }).refine((value) => {
  const url = new URL(value);
  const sslModes = url.searchParams.getAll("sslmode");
  return Boolean(url.hostname && url.pathname.length > 1) &&
    sslModes.every((mode) => mode === "verify-full");
});

function readableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const database = {
  DATABASE_URL: databaseUrl,
  DATABASE_CA_FILE: required.refine(readableFile),
};
const workload = {
  SUPABASE_URL: origin,
  SUPABASE_PUBLISHABLE_KEY: required,
  STORAGE_IDENTITY_SECRET_REF: required,
  INTEGRATION_MODE: z.enum(["fixture", "sandbox", "production"]),
  ...database,
};
const google = {
  GOOGLE_CLIENT_ID: required,
  GOOGLE_CLIENT_SECRET: required,
  GOOGLE_REDIRECT_URI: webUrl.refine(
    (value) => new URL(value).pathname === "/api/v1/gmail/callback",
  ),
  AWS_REGION: required,
  OAUTH_KMS_KEY_ARN: required,
};
const sandbox = z.object({
  TEST_RECIPIENT_ALLOWLIST: required.refine((value) =>
    value.split(",").every((recipient) => z.email().safeParse(recipient.trim()).success),
  ),
});
const schemas = new Map([
  ["client", z.object({
    VITE_API_BASE_URL: z.union([
      z.literal("/api/v1"),
      webUrl.refine((value) => new URL(value).pathname === "/api/v1"),
    ]),
    VITE_SUPABASE_URL: origin,
    VITE_SUPABASE_PUBLISHABLE_KEY: required,
  })],
  ["server", z.object({
    PORT: z.string().regex(/^\d+$/).transform(Number).pipe(z.int().min(1).max(65535)).optional(),
    WEB_ORIGIN: origin,
    API_PUBLIC_ORIGIN: origin,
    SUPABASE_JWT_AUDIENCE: z.literal("authenticated"),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    ...workload,
  })],
  ["worker", z.object(workload)],
  ["migration", z.object({
    MIGRATION_DATABASE_URL: databaseUrl,
    DATABASE_CA_FILE: database.DATABASE_CA_FILE,
  })],
]);

const target = process.argv[2];
const schema = schemas.get(target);
if (!schema || process.argv.length !== 3) {
  console.error("Usage: npm run config:check -- <client|server|worker|migration>");
  process.exit(1);
}

const checks = [schema];
if (target === "server" || target === "worker") {
  if (process.env.INTEGRATION_MODE === "sandbox") checks.push(sandbox);
  if (process.env.INTEGRATION_MODE === "sandbox" || process.env.INTEGRATION_MODE === "production") {
    checks.push(z.object(google));
    if (target === "worker") {
      checks.push(z.object({
        DISCOVERY_PROVIDER_SECRET_REF: required,
        MODEL_ENDPOINT: webUrl,
      }));
    }
  }
}

const invalidKeys = new Set();
for (const check of checks) {
  const result = check.safeParse(process.env);
  if (result.success) continue;
  for (const issue of result.error.issues) invalidKeys.add(issue.path[0]);
}
if (invalidKeys.size > 0) {
  for (const key of invalidKeys) {
    const requirement = key === "DATABASE_CA_FILE"
      ? "must point to a readable database CA file"
      : "is missing or invalid";
    console.error(`Configuration error: ${key} ${requirement}.`);
  }
  process.exit(1);
}

console.log(`Configuration validated for ${target}. Check database connectivity with GET /health/ready once the API is running.`);
