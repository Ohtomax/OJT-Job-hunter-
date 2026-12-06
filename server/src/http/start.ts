import { resolve } from "node:path";
import { isIP } from "node:net";
import { createClient } from "redis";
import { KMSClient } from "@aws-sdk/client-kms";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { createDatabasePool } from "../integrations/database.js";
import { createSupabaseAuthenticator } from "../middleware/candidate-auth.js";
import { createRedisRateStore } from "../integrations/redis-rate-store.js";
import { createGoogleMailAuth, revokeGoogleGrant } from "../integrations/google-mail-auth.js";
import { createKmsDataKeys } from "../integrations/kms-data-keys.js";
import { createConsentService } from "../modules/gmail/consent-service.js";
import { createTokenEncryption } from "../modules/gmail/token-envelope.js";
import { createCandidateStorage } from "../integrations/candidate-storage.js";
import { createApp } from "./app.js";
import { createChatgptPlan } from "../integrations/chatgpt-plan.js";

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
  CHATGPT_PLUS_LOCAL: z.enum(["0", "1"]).default("0"),
  STORAGE_IDENTITY_SECRET_REF: z.string().trim().optional(),
  AWS_REGION: z.string().trim().optional(),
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
}).refine(value => value.CHATGPT_PLUS_LOCAL === "0" || (value.INTEGRATION_MODE !== "production"
  && ["localhost", "127.0.0.1"].includes(new URL(value.WEB_ORIGIN).hostname) && !value.TRUST_PROXY_CIDRS.length), {
  path: ["CHATGPT_PLUS_LOCAL"],
}).safeParse(process.env);

if (!config.success) {
  for (const issue of config.error.issues) console.error(`Invalid server setting: ${String(issue.path[0])}`);
  process.exit(1);
}

const { data } = config;
const googleConfig = data.INTEGRATION_MODE === "fixture" ? undefined : z.object({
  GOOGLE_CLIENT_ID: z.string().trim().min(1),
  GOOGLE_CLIENT_SECRET: z.string().trim().min(1),
  GOOGLE_REDIRECT_URI: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = new URL(value);
    return url.pathname === "/api/v1/gmail/callback" && !url.username && !url.password && !url.search && !url.hash;
  }),
  API_PUBLIC_ORIGIN: z.url({ protocol: /^https?$/ }),
  AWS_REGION: z.string().trim().min(1),
  OAUTH_KMS_KEY_ARN: z.string().trim().min(1),
}).refine(value => new URL(value.GOOGLE_REDIRECT_URI).origin === value.API_PUBLIC_ORIGIN
  && (data.INTEGRATION_MODE !== "production" || value.API_PUBLIC_ORIGIN.startsWith("https://")),
{ path: ["GOOGLE_REDIRECT_URI"] }).safeParse(process.env);
if (googleConfig && !googleConfig.success) {
  for (const issue of googleConfig.error.issues) console.error(`Invalid server setting: ${String(issue.path[0])}`);
  process.exit(1);
}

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
  const google = googleConfig?.data;
  const kms = google && new KMSClient({ region: google.AWS_REGION, maxAttempts: 2 });
  const secrets = data.STORAGE_IDENTITY_SECRET_REF && data.AWS_REGION
    ? new SecretsManagerClient({ region: data.AWS_REGION, maxAttempts: 2 }) : undefined;
  const storage = secrets && data.STORAGE_IDENTITY_SECRET_REF ? createCandidateStorage({
    url: data.SUPABASE_URL, publishableKey: data.SUPABASE_PUBLISHABLE_KEY,
    secretRef: data.STORAGE_IDENTITY_SECRET_REF, secretManager: secrets, purpose: "api",
  }) : undefined;
  const encryption = google && kms && createTokenEncryption(createKmsDataKeys(kms), google.OAUTH_KMS_KEY_ARN);
  const googleConsent = google && encryption && {
    secureCookie: google.GOOGLE_REDIRECT_URI.startsWith("https://"),
    service: createConsentService(pool, createGoogleMailAuth({
      clientId: google.GOOGLE_CLIENT_ID, clientSecret: google.GOOGLE_CLIENT_SECRET, redirectUri: google.GOOGLE_REDIRECT_URI,
    }), encryption),
  };
  const chatgptPlan = data.CHATGPT_PLUS_LOCAL === "1" ? createChatgptPlan() : undefined;
  const app = createApp({
    pool, authenticate, rateStore: createRedisRateStore(redis),
    webOrigin: data.WEB_ORIGIN, trustedProxies: data.TRUST_PROXY_CIDRS,
    googleConsent,
    gmailRevocation: encryption && { encryption, revoke: revokeGoogleGrant },
    cvStorage: storage,
    chatgptPlan,
  });
  const listener = chatgptPlan ? app.listen(data.PORT, "127.0.0.1") : app.listen(data.PORT);
  function disconnectRedis() {
    if (redis.isOpen) redis.destroy();
  }
  listener.once("error", () => {
    console.error("The API could not listen on its configured port.");
    disconnectRedis();
    kms?.destroy();
    secrets?.destroy();
    void pool.end().finally(() => { process.exitCode = 1; });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => listener.close(() => {
      disconnectRedis();
      kms?.destroy();
      secrets?.destroy();
      void pool.end();
    }));
  }
} catch {
  console.error("The API could not initialize. Check DATABASE_URL and DATABASE_CA_FILE.");
  process.exitCode = 1;
}
