import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createClient } from "redis";
import { z } from "zod";
import { createDatabasePool } from "../integrations/database.js";
import { createRedisRateStore } from "../integrations/redis-rate-store.js";
import { localGmail, localStorage } from "../integrations/local-services.js";
import { createGoogleMailAuth, revokeGoogleGrant } from "../integrations/google-mail-auth.js";
import { createConsentService } from "../modules/gmail/consent-service.js";
import { createChatgptPlan } from "../integrations/chatgpt-plan.js";
import { createApp } from "./app.js";
import { createPortalAssist } from "../modules/applications/portal-assist.js";

async function start() {
  const settings = z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
    REDIS_URL: z.url().refine(value => /^redis:\/\/127\.0\.0\.1:\d+$/.test(value)),
    PORT: z.coerce.number().int().min(1).max(65535),
    CHATGPT_PLUS_LOCAL: z.enum(["0", "1"]).default("0"),
    OJT_PUBLIC_FEED_IDS: z.string().default("[]"),
    OJT_JOB_ALERTS: z.enum(["0", "1"]).default("0"),
    OJT_DISCOVERY_RESTORE_HOLD: z.enum(["0", "1"]).default("0"),
  }).parse(process.env);
  const frontend = fileURLToPath(new URL("../../../client/dist", import.meta.url));
  await access(join(frontend, "index.html"));
  const webOrigin = `http://127.0.0.1:${settings.PORT}`;
  const pool = createDatabasePool(settings.DATABASE_URL, null);
  const portalAssist = createPortalAssist(pool, {
    restoreHold: settings.OJT_DISCOVERY_RESTORE_HOLD === "1", executable: process.env.OJT_DISCOVERY_BROWSER_PATH,
  });
  pool.on("error", () => console.error("The local database connection was lost."));
  const redis = createClient({
    url: settings.REDIS_URL, disableOfflineQueue: true, socket: { connectTimeout: 2_000 },
  });
  redis.on("error", () => {});
  try {
    const cvStorage = localStorage("api");
    const exec = promisify(execFile);
    async function ready() {
      const servicePaths = ["/auth/v1/health", "/storage/v1/status"];
      await Promise.all([
        ...servicePaths.map(async path => {
          const response = await fetch(new URL(path, process.env.LOCAL_STORAGE_ORIGIN), {
            signal: AbortSignal.timeout(1_000), redirect: "error",
          });
          await response.body?.cancel();
          if (!response.ok) throw new Error("A private Storage dependency is unavailable.");
        }),
        redis.ping(),
        exec("docker", ["exec", "ojt-job-hunter-scanner", "clamdscan", "--ping", "1"], { timeout: 1_500 }),
      ]);
    }
    await redis.connect();
    await Promise.all([ready(), cvStorage()]);
    const { rows } = await pool.query<{ id: string | null }>("select app.current_workspace() as id");
    const workspaceId = z.uuid().parse(rows[0]?.id);
    const gmail = localGmail();
    const app = createApp({
      pool, webOrigin, cvStorage, rateStore: createRedisRateStore(redis),
      local: { workspaceId, frontend, ready, gmailMode: gmail?.mode ?? "fixture", overnightBackground: true,
        mailAlerts: settings.OJT_JOB_ALERTS === "1",
        licensedFeeds: z.array(z.strictObject({ id: z.string().min(1).max(100), until: z.iso.datetime({ offset: true }).optional() }))
          .max(20).parse(JSON.parse(settings.OJT_PUBLIC_FEED_IDS)),
        discoveryRestoreHold: settings.OJT_DISCOVERY_RESTORE_HOLD === "1", portalAssist },
      googleConsent: gmail && {
        service: createConsentService(pool, createGoogleMailAuth({
          clientId: gmail.clientId, clientSecret: gmail.clientSecret,
          redirectUri: `${webOrigin}/api/v1/gmail/callback`,
        }), gmail.encryption),
        secureCookie: false,
      },
      gmailRevocation: gmail && { encryption: gmail.encryption, revoke: revokeGoogleGrant },
      chatgptPlan: settings.CHATGPT_PLUS_LOCAL === "1" ? createChatgptPlan() : undefined,
    });
    const listener = app.listen(settings.PORT, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => {
          app.emit("overnight:shutdown");
          listener.close(() => resolve());
        });
      }
    });
  } finally {
    await portalAssist.shutdown();
    if (redis.isOpen) redis.destroy();
    await pool.end();
  }
}

start().catch(() => {
  console.error("The local API could not start. Check its port, database, Redis, and private Storage.");
  process.exitCode = 1;
});
