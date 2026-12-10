import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const project = "ojt-job-hunter";
export const scanner = `${project}-scanner`;
export const redis = `${project}-redis`;
const dbContainer = `${project}-db`;
const composeFile = fileURLToPath(new URL("./local/compose.yaml", import.meta.url));
export const storageOrigin = "http://127.0.0.1:54321";

export function run(program, args, { input, env, quiet = false, optional = false, reportOutputOnError = false } = {}) {
  const result = spawnSync(program, args, {
    encoding: "utf8", input, env, maxBuffer: 8 * 1024 * 1024,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", quiet ? "pipe" : "inherit"],
  });
  if (result.status === 0) return result.stdout.trim();
  if (optional) return null;
  if (reportOutputOnError && result.stdout) process.stderr.write(result.stdout);
  throw new Error(`Could not complete ${program} ${args[0]}.`);
}

export function docker(args, options) { return run("docker", args, options); }
export function compose(args, options) {
  return docker(["compose", "-f", composeFile, ...args], options);
}

export function serviceSettings(credentials) {
  const jwtSecret = credentials["jwt-secret"];
  function token(role) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ role, iss: "local-ojt", exp: 4_102_444_800 })).toString("base64url");
    const message = `${header}.${claims}`;
    return `${message}.${createHmac("sha256", jwtSecret).update(message).digest("base64url")}`;
  }
  const publishableKey = token("anon");
  const adminKey = token("service_role");
  return {
    storageOrigin, publishableKey, adminKey,
    adminUrl: `postgresql://supabase_admin:${credentials["database"]}@127.0.0.1:54322/postgres`,
    composeEnv: {
      ...process.env,
      OJ_LOCAL_DB_PASSWORD: credentials["database"],
      OJ_LOCAL_JWT_SECRET: jwtSecret,
      OJ_LOCAL_ANON_KEY: publishableKey,
      OJ_LOCAL_SERVICE_KEY: adminKey,
    },
  };
}

export function checkDocker() {
  const endpoint = process.env.DOCKER_HOST || docker([
    "context", "inspect", "--format", "{{.Endpoints.docker.Host}}",
  ], { quiet: true });
  if (!/^(unix|npipe):/.test(endpoint)) throw new Error("Select a local Docker context before starting the workspace.");
  if (docker(["info", "--format", "{{.ServerVersion}}"], { quiet: true, optional: true }) === null) {
    throw new Error("Start Docker Desktop or the local Docker daemon before starting the workspace.");
  }
}

export function sql(input, { quiet = false } = {}) {
  return docker(["exec", "-i", dbContainer, "psql", "-X", "-U", "supabase_admin", "-d", "postgres", "-Atv", "ON_ERROR_STOP=1"],
    { input, quiet });
}

export async function migrate(root) {
  const directory = join(root, "supabase", "migrations");
  const files = (await readdir(directory)).filter(file => /^\d{14}_[a-z0-9_]+\.sql$/.test(file)).sort();
  sql(`
    create schema if not exists ojt_local_maintenance;
    revoke all on schema ojt_local_maintenance from public;
    create table if not exists ojt_local_maintenance.migrations (name text primary key);
  `);
  for (const file of files) {
    const migration = (await readFile(join(directory, file), "utf8")).trim();
    if (!/^begin;/i.test(migration) || !/commit;$/i.test(migration)) throw new Error(`Migration ${file} must be transactional.`);
    sql(`
      begin;
      select pg_advisory_xact_lock(600001) as locked \\gset
      select not exists(select from ojt_local_maintenance.migrations where name = '${file}') as pending \\gset
      \\if :pending
      ${migration.replace(/^begin;/i, "").replace(/commit;$/i, "")}
      insert into ojt_local_maintenance.migrations values ('${file}');
      \\endif
      commit;
    `);
  }
}

export async function startSupport(env, signal) {
  compose(["up", "-d"], { env });
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline && !signal.aborted) {
    const redisReady = docker(["exec", redis, "redis-cli", "ping"], { quiet: true, optional: true }) === "PONG";
    const scannerReady = docker(["exec", scanner, "clamdscan", "--ping", "1"], { quiet: true, optional: true }) !== null;
    const services = await Promise.all(["/auth/v1/health", "/storage/v1/status"].map(async path => {
      try {
        const response = await fetch(new URL(path, storageOrigin), { signal: AbortSignal.timeout(1_000) });
        await response.body?.cancel();
        return response.ok;
      } catch { return false; }
    }));
    if (redisReady && scannerReady && services.every(Boolean)) return;
    await delay(2_000, undefined, { signal });
  }
  signal.throwIfAborted();
  throw new Error("Local services did not become ready. Check Docker Compose logs for PostgreSQL, Storage, Redis and ClamAV.");
}

export function runChild(entry, env) {
  return spawn(process.execPath, [entry], { env, stdio: "inherit" });
}
