import { randomBytes } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { bootstrap, privateState, workers } from "./local-bootstrap.mjs";
import { checkDocker, compose, migrate, run, runChild, serviceSettings, startSupport } from "./local-services.mjs";
import { withWorkspaceLock } from "./local-state-lock.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const stateDir = join(root, ".local");
const stopping = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => stopping.abort());

async function hasMarker(name) {
  try {
    await access(join(stateDir, name));
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function configuration() {
  let file = {};
  try {
    file = parseEnv(await readFile(join(root, ".env.local"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const settings = { ...file, ...process.env };
  const port = Number(settings.OJT_PORT || "3000");
  const restored = await hasMarker("restore-fixture");
  const mode = restored ? "fixture" : settings.OJT_GMAIL_MODE || "fixture";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !["fixture", "sandbox", "live"].includes(mode)) {
    throw new Error("Set OJT_PORT to a valid port and OJT_GMAIL_MODE to fixture, sandbox or live.");
  }
  const integration = {
    INTEGRATION_MODE: mode === "live" ? "production" : mode,
    CHATGPT_PLUS_LOCAL: restored ? "0" : settings.CHATGPT_PLUS_LOCAL || "0",
  };
  if (mode !== "fixture") {
    const required = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
    if (mode === "sandbox") required.push("TEST_RECIPIENT_ALLOWLIST");
    for (const key of required) {
      if (!settings[key]?.trim()) throw new Error(`Set ${key} for Gmail ${mode} mode.`);
      integration[key] = settings[key].trim();
    }
    const active = settings.OJT_MAIL_KEY_REF || "v1";
    const refs = new Set([active, ...(settings.OJT_PREVIOUS_MAIL_KEY_REFS?.split(",").filter(Boolean) ?? [])]);
    const keyring = Object.create(null);
    for (const reference of refs) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(reference)) throw new Error("Invalid local Gmail key reference.");
      keyring[reference] = storedKey(reference, reference === active);
    }
    Object.assign(integration, { LOCAL_MAIL_KEY_REF: active, LOCAL_MAIL_KEYS: JSON.stringify(keyring) });
  }
  if (!restored && settings.LOCAL_LICENSED_FEEDS_PATH) {
    integration.LOCAL_LICENSED_FEEDS = await readFile(settings.LOCAL_LICENSED_FEEDS_PATH, "utf8");
  }
  let modelEndpoint;
  if (!restored && settings.LOCAL_MODEL_ENDPOINT) {
    const model = new URL(settings.LOCAL_MODEL_ENDPOINT);
    if (!["http:", "https:"].includes(model.protocol) || model.hostname !== "127.0.0.1"
      || model.username || model.password || model.search || model.hash) {
      throw new Error("Set LOCAL_MODEL_ENDPOINT to a fixed IPv4 loopback URL.");
    }
    modelEndpoint = model.href;
  }
  const mailAlerts = !restored && settings.OJT_JOB_ALERTS === "1";
  return { port, mode, integration, modelEndpoint, restored, mailAlerts,
    browserPath: restored ? undefined : settings.OJT_DISCOVERY_BROWSER_PATH,
    alertIntakePath: restored ? undefined : settings.OJT_ALERT_INTAKE_PATH || (mailAlerts ? join(homedir(), ".ojt-job-alerts") : undefined) };
}

function storedKey(reference, create) {
  const service = `ojt-job-hunter-gmail-${reference}`;
  const keychain = process.platform === "darwin";
  const read = () => keychain
    ? run("security", ["find-generic-password", "-s", service, "-a", "ojt-job-hunter", "-w"], { quiet: true, optional: true })
    : run("secret-tool", ["lookup", "service", service], { quiet: true, optional: true });
  const existing = read();
  if (existing && /^[a-f0-9]{64}$/.test(existing)) return existing;
  if (existing || !create) throw new Error(`Gmail credential key ${reference} is unavailable.`);
  const key = randomBytes(32).toString("hex");
  if (keychain) {
    run("security", ["add-generic-password", "-s", service, "-a", "ojt-job-hunter", "-w", key], { quiet: true });
  } else {
    run("secret-tool", ["store", "--label=OJT Job Hunter Gmail", "service", service], { input: key, quiet: true });
  }
  if (read() !== key) throw new Error("The operating system credential store could not save the Gmail key.");
  return key;
}

async function monitor(origin, exits) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !stopping.signal.aborted) {
    const event = await Promise.race([
      exits,
      (async () => {
        try {
          const response = await fetch(`${origin}/health/ready`, { signal: AbortSignal.timeout(1_000) });
          await response.body?.cancel();
          if (response.ok) return "ready";
        } catch { /* Wait for the server to listen. */ }
        await delay(400);
        return "retry";
      })(),
    ]);
    if (event === "ready") {
      console.log(`OJT Job Hunter is ready at ${origin}`);
      await exits;
      return;
    }
  }
  if (!stopping.signal.aborted) throw new Error("The API did not become ready.");
}

async function start() {
  const [nodeMajor, nodeMinor] = process.versions.node.split(".").map(Number);
  if (nodeMajor !== 24 || nodeMinor < 12) throw new Error("Install Node.js 24.12 or later in the Node 24 series.");
  const [npmMajor, npmMinor, npmPatch] = run("npm", ["--version"]).split(".").map(Number);
  if (npmMajor !== 11 || npmMinor < 6 || (npmMinor === 6 && npmPatch < 2)) {
    throw new Error("Install npm 11.6.2 or later in the npm 11 series.");
  }
  checkDocker();
  await withWorkspaceLock(stateDir, async () => {
    if (await hasMarker("erase-pending") || await hasMarker("restore-pending")) {
      throw new Error("Workspace maintenance is incomplete. Finish the erasure procedure before retrying.");
    }
    const { port, mode, integration, modelEndpoint, restored, alertIntakePath, browserPath, mailAlerts } = await configuration();
    const origin = `http://127.0.0.1:${port}`;
    const credentials = await privateState(stateDir);
    const services = serviceSettings(credentials);
    const children = [];
    let failingChild;
    let startedSupport = false;
    try {
      console.log("Building the browser, API and workers…");
      const env = { ...process.env, VITE_WORKSPACE_MODE: "local", VITE_LOCAL_STORAGE_ORIGIN: services.storageOrigin };
      for (const workspace of ["client", "server", "worker"]) {
        run("npm", ["run", "build", "--workspace", workspace], { env, reportOutputOnError: true });
      }
      if (stopping.signal.aborted) return;
      console.log("Starting local PostgreSQL, private Storage, Redis and ClamAV…");
      startedSupport = true;
      await startSupport(services.composeEnv, stopping.signal);
      await migrate(root);
      if (stopping.signal.aborted) return;
      const runtime = await bootstrap({ ...services, credentials, fixture: mode === "fixture" });
      if (stopping.signal.aborted) return;
      const common = {
        PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "",
        OJT_LOCAL_WORKSPACE: "1", PORT: String(port), LOCAL_STORAGE_ORIGIN: services.storageOrigin,
        OJT_DISCOVERY_RESTORE_HOLD: restored ? "1" : "0",
        SUPABASE_PUBLISHABLE_KEY: services.publishableKey, REDIS_URL: "redis://127.0.0.1:56379",
      };
      const { LOCAL_LICENSED_FEEDS, ...provider } = integration;
      const spawnService = (label, entry, env) => {
        const child = runChild(join(root, entry), env);
        const done = new Promise(resolve => {
          function exited() {
            if (!stopping.signal.aborted) {
              failingChild = label;
              stopping.abort();
            }
            resolve();
          }
          child.once("exit", exited);
          child.once("error", exited);
        });
        children.push({ child, done });
      };
      spawnService("API", "server/dist/http/local-start.js", {
        OJT_JOB_ALERTS: mailAlerts ? "1" : "0",
        ...(LOCAL_LICENSED_FEEDS && { OJT_PUBLIC_FEED_IDS: JSON.stringify(
          JSON.parse(LOCAL_LICENSED_FEEDS).adapters.map(({ id, authorization_until }) => ({ id, until: authorization_until }))) }),
        ...common, ...provider, ...runtime.storage.api, DATABASE_URL: runtime.runtimeUrl.api,
        ...(browserPath && { OJT_DISCOVERY_BROWSER_PATH: browserPath }),
      });
      for (const capability of Object.keys(workers)) {
        const mail = ["dispatch", "poll_thread", "reconcile"].includes(capability);
        const options = mail ? provider : { INTEGRATION_MODE: provider.INTEGRATION_MODE };
        if (mailAlerts && ["discovery", "alert_intake"].includes(capability)) options.OJT_JOB_ALERTS = "1";
        if (capability === "discovery" && LOCAL_LICENSED_FEEDS) options.LOCAL_LICENSED_FEEDS = LOCAL_LICENSED_FEEDS;
        if (capability === "discovery" && browserPath) options.OJT_DISCOVERY_BROWSER_PATH = browserPath;
        if (capability === "alert_intake" && alertIntakePath) options.OJT_ALERT_INTAKE_PATH = alertIntakePath;
        if (modelEndpoint && ["tailoring", "extract_reply", "evaluate_lead"].includes(capability)) options.LOCAL_MODEL_ENDPOINT = modelEndpoint;
        const storage = ["parse_cv", "check_document", "storage_maintenance", "tailoring", "dispatch"].includes(capability)
          ? runtime.storage.worker : undefined;
        spawnService(`worker ${capability}`, "worker/dist/start.js", {
          ...common, ...options, ...storage, WORKER_CAPABILITY: capability,
          CLAMSCAN_PATH: join(root, "scripts/local-clamscan.sh"), DATABASE_URL: runtime.runtimeUrl[capability],
        });
      }
      const finished = new Promise(resolve => stopping.signal.addEventListener("abort", resolve, { once: true }));
      await monitor(origin, finished);
    } finally {
      stopping.abort();
      const drainTimeout = setTimeout(() => {
        for (const { child } of children) child.kill("SIGKILL");
      }, 120_000);
      for (const { child } of children) child.kill("SIGTERM");
      await Promise.all(children.map(({ done }) => done));
      clearTimeout(drainTimeout);
      if (startedSupport) compose(["stop", "-t", "10"], { env: services.composeEnv });
    }
    if (failingChild) throw new Error(`The ${failingChild} exited. See its startup output above.`);
  });
}

start().catch(error => {
  if (error.name === "AbortError") return;
  console.error(error.message);
  process.exitCode = 1;
});
