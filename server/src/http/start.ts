import { resolve } from "node:path";
import { isIP } from "node:net";
import { createClient } from "redis";
import { z } from "zod";
import { createDatabasePool } from "../integrations/database.js";
import { createSupabaseAuthenticator } from "../middleware/candidate-auth.js";
import { createRedisRateStore } from "../integrations/redis-rate-store.js";
import { createApp } from "./app.js";

const config = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  DATABASE_CA_FILE: z.string().trim().min(1),
  SUPABASE_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z.string().trim().min(1),
  SUPABASE_JWT_AUDIENCE: z.literal("authenticated"),
  WEB_ORIGIN: z.url({ protocol: /^https?$/ }).refine(value => new URL(value).origin === value),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  INTEGRATION_MODE: z.enum(["fixture", "sandbox", "production"]),
  TRUST_PROXY_CIDRS: z.string().optional().transform(input => input?.trim() ? input.split(",").map(part => part.trim()) : [])
    .refine(entries => entries.every((entry) => {
      const [address, prefix] = entry.split("/");
      const family = isIP(address ?? "");
      return family !== 0 && /^[0-9]+$/.test(prefix ?? "")
        && Number(prefix) <= (family === 4 ? 32 : 128) && entry.split("/").length === 2;
    })),
}).refine((value) => {
  const redisUrl = new URL(value.REDIS_URL);
  return value.INTEGRATION_MODE !== "production" || (redisUrl.protocol === "rediss:" && redisUrl.password.length > 0);
}, {
  path: ["REDIS_URL"],
}).safeParse(process.env);

if (!config.success) {
  for (const issue of config.error.issues) console.error(`Invalid server setting: ${String(issue.path[0])}`);
  process.exit(1);
}

const { data } = config;
try {
  const directory = process.env.INIT_CWD || process.cwd();
  const pool = createDatabasePool(data.DATABASE_URL, resolve(directory, data.DATABASE_CA_FILE));
  pool.on("error", () => console.error("A database connection became unavailable."));
  const redis = createClient({ url: data.REDIS_URL, disableOfflineQueue: true, socket: { connectTimeout: 2_000 } });
  redis.on("error", () => {});
  void redis.connect().catch(() => console.error("The request limit store could not connect."));
  const authenticate = createSupabaseAuthenticator({
    supabaseUrl: data.SUPABASE_URL,
    supabasePublishableKey: data.SUPABASE_PUBLISHABLE_KEY,
    audience: data.SUPABASE_JWT_AUDIENCE,
  });
  const listener = createApp({
    pool, authenticate, rateStore: createRedisRateStore(redis),
    webOrigin: data.WEB_ORIGIN, trustedProxies: data.TRUST_PROXY_CIDRS,
  }).listen(data.PORT);
  function disconnectRedis() {
    if (redis.isOpen) redis.destroy();
  }
  listener.once("error", () => {
    console.error("The API could not listen on its configured port.");
    disconnectRedis();
    void pool.end().finally(() => { process.exitCode = 1; });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => listener.close(() => {
      disconnectRedis();
      void pool.end();
    }));
  }
} catch {
  console.error("The API could not initialize. Check DATABASE_URL and DATABASE_CA_FILE.");
  process.exitCode = 1;
}
