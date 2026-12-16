import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { KMSClient } from "@aws-sdk/client-kms";
import { createCandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import { createCvOrphanSweep } from "@ojt-job-hunter/server/cv-orphan-sweep";
import { createDatabasePool } from "@ojt-job-hunter/server/database";
import { createKmsDataKeys } from "@ojt-job-hunter/server/kms-data-keys";
import { createTokenEncryption } from "@ojt-job-hunter/server/token-envelope";
import { localGmail, localStorage } from "@ojt-job-hunter/server/local-services";
import { createRedisRateStore } from "@ojt-job-hunter/server/redis-rate-store";
import { createClient } from "redis";
import { z } from "zod";
import { createClamScanner } from "./handlers/cv-document.js";
import { createCvParseJob } from "./handlers/cv-parse-job.js";
import { createDocumentCheckJob } from "./handlers/document-check-job.js";
import { createFixtureFeeds } from "./adapters/fixture-feeds.js";
import { employerSources } from "./adapters/employer-catalog.js";
import { syncSourceCatalog } from "./adapters/source-registry.js";
import { leadPageSource } from "./adapters/lead-page.js";
import { runLeadPage } from "./handlers/lead-page-job.js";
import { alertSources } from "./adapters/alert-catalog.js";
import { createAlertIntakeWorker } from "./handlers/alert-intake-job.js";
import { createLeadEvaluationWorker } from "./handlers/lead-evaluation-job.js";
import { createLicensedFeeds } from "./adapters/licensed-json-feed.js";
import { createDiscoveryWorker } from "./handlers/discovery-job.js";
import { createQualificationWorker } from "./handlers/qualification-job.js";
import { fixtureTailoring } from "./handlers/application-packet.js";
import { createLocalReplyExtraction, createLocalTailoring, createPrivateReplyExtraction, createPrivateTailoring } from "./adapters/private-inference.js";
import { createTailoringWorker } from "./handlers/tailoring-job.js";
import { createFixtureGmail, createGmailTransport } from "./adapters/gmail-send.js";
import { createDispatchWorker } from "./handlers/dispatch-job.js";
import { createMailboxAccess } from "./adapters/gmail-mailbox.js";
import { searchSentApplication } from "./adapters/gmail-reconciliation.js";
import { createReconciliationWorker } from "./handlers/reconcile-job.js";
import { readGmailThread } from "./adapters/gmail-thread.js";
import { createThreadPollWorker } from "./handlers/thread-poll-job.js";
import { createReplyWorker } from "./handlers/reply-extraction-job.js";
import { fixtureReply } from "./handlers/reply-evidence.js";

const environment = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  DATABASE_CA_FILE: z.string().trim().optional(),
  WORKER_CAPABILITY: z.enum(["parse_cv", "check_document", "storage_maintenance", "discovery", "alert_intake", "evaluate_lead", "tailoring", "dispatch", "reconcile", "poll_thread", "extract_reply"]).default("parse_cv"),
  INTEGRATION_MODE: z.enum(["fixture", "sandbox", "production"]).default("fixture"),
}).safeParse(process.env);
if (!environment.success) {
  for (const issue of environment.error.issues) console.error(`Invalid worker setting: ${String(issue.path[0])}`);
  process.exit(1);
}

const data = environment.data;
const local = process.env.OJT_LOCAL_WORKSPACE === "1";
const localModel = local ? process.env.LOCAL_MODEL_ENDPOINT : undefined;
if (!local && !data.DATABASE_CA_FILE) {
  console.error("A database CA file is required.");
  process.exit(1);
}
const storageSettings = z.object({
  SUPABASE_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z.string().trim().min(1),
  STORAGE_IDENTITY_SECRET_REF: z.string().trim().min(1),
  AWS_REGION: z.string().trim().min(1),
  CLAMSCAN_PATH: z.string().trim().optional(),
});
const feedSettings = z.object({
  DISCOVERY_PROVIDER_SECRET_REF: z.string().trim().min(1),
  AWS_REGION: z.string().trim().min(1),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
}).refine(value => data.INTEGRATION_MODE !== "production"
  || (new URL(value.REDIS_URL).protocol === "rediss:" && new URL(value.REDIS_URL).password.length > 0),
{ path: ["REDIS_URL"] });
const gmailSettings = z.object({
  GOOGLE_CLIENT_ID: z.string().trim().min(1), GOOGLE_CLIENT_SECRET: z.string().min(1),
  OAUTH_KMS_KEY_ARN: z.string().trim().min(1), AWS_REGION: z.string().trim().min(1),
});
const modelSettings = z.object({ MODEL_ENDPOINT: z.url({ protocol: /^https$/ }), AWS_REGION: z.string().trim().min(1) });

function readSettings<Value>(schema: z.ZodType<Value>): Value {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) console.error(`Invalid worker setting: ${String(issue.path[0])}`);
    process.exit(1);
  }
  return parsed.data;
}

try {
  const pool = createDatabasePool(data.DATABASE_URL, local ? null : resolve(process.env.INIT_CWD || process.cwd(), data.DATABASE_CA_FILE!));
  pool.on("error", () => console.error("A worker database connection became unavailable."));
  const mailCapability = ["dispatch", "poll_thread", "reconcile"].includes(data.WORKER_CAPABILITY);
  const localMail = local && mailCapability ? localGmail() : undefined;
  const maintenance = data.WORKER_CAPABILITY === "storage_maintenance";
  let secretManager: SecretsManagerClient | undefined;
  let kms: KMSClient | undefined;
  let redis: ReturnType<typeof createClient> | undefined;

  const stopping = new AbortController();
  const mailAlerts = local && process.env.OJT_JOB_ALERTS === "1" && process.env.OJT_DISCOVERY_RESTORE_HOLD !== "1";
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopping.abort());
  try {
    let perform: () => Promise<boolean>;
    if (data.WORKER_CAPABILITY === "evaluate_lead") {
      perform = local ? createLeadEvaluationWorker(pool, localModel) : async () => false;
    } else if (data.WORKER_CAPABILITY === "alert_intake") {
      const path = local && process.env.OJT_DISCOVERY_RESTORE_HOLD !== "1" ? process.env.OJT_ALERT_INTAKE_PATH : undefined;
      const intake = local && process.env.OJT_DISCOVERY_RESTORE_HOLD !== "1"
        ? createAlertIntakeWorker(pool, path, alertSources(mailAlerts), runLeadPage) : async () => false;
      let nextCleanup = 0;
      perform = async () => {
        if (local && Date.now() >= nextCleanup) {
          nextCleanup = Date.now() + 60_000;
          await pool.query("select app.purge_expired_job_alert_previews(),app.purge_expired_leads(),app.purge_expired_discovery_runs()");
        }
        return intake();
      };
    } else if (data.WORKER_CAPABILITY === "discovery") {
      let adapters = createFixtureFeeds(local);
      if (local && (process.env.LOCAL_LICENSED_FEEDS || data.INTEGRATION_MODE !== "fixture")) {
        adapters = process.env.LOCAL_LICENSED_FEEDS ? createLicensedFeeds(JSON.parse(process.env.LOCAL_LICENSED_FEEDS)) : [];
        if (adapters.length) {
          const redisUrl = readSettings(z.object({ REDIS_URL: z.string().regex(/^redis:\/\/127\.0\.0\.1:\d+$/) })).REDIS_URL;
          redis = createClient({ url: redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 2_000 } });
          redis.on("error", () => {});
          await redis.connect();
        }
      } else if (data.INTEGRATION_MODE !== "fixture") {
        const settings = readSettings(feedSettings);
        secretManager = new SecretsManagerClient({ region: settings.AWS_REGION, maxAttempts: 2 });
        const secret = await secretManager.send(new GetSecretValueCommand({ SecretId: settings.DISCOVERY_PROVIDER_SECRET_REF }));
        adapters = createLicensedFeeds(JSON.parse(secret.SecretString ?? "") as unknown);
        redis = createClient({ url: settings.REDIS_URL, disableOfflineQueue: true, socket: { connectTimeout: 2_000 } });
        redis.on("error", () => {});
        await redis.connect();
      }
      if (local) {
        const registered = employerSources([...adapters.map(adapter => adapter.id), "fixture_linkedin", "fixture_jobstreet"]);
        await syncSourceCatalog(pool, [...registered, ...alertSources(mailAlerts), leadPageSource()]);
        if (process.env.OJT_DISCOVERY_RESTORE_HOLD !== "1") {
          if (!redis) {
            const redisUrl = readSettings(z.object({ REDIS_URL: z.string().regex(/^redis:\/\/127\.0\.0\.1:\d+$/) })).REDIS_URL;
            redis = createClient({ url: redisUrl, disableOfflineQueue: true, socket: { connectTimeout: 2_000 } });
            redis.on("error", () => {});
            await redis.connect();
          }
          adapters.push(...registered.flatMap(entry => entry.adapter ? [entry.adapter] : []));
        }
      }
      const discovery = createDiscoveryWorker(pool, adapters, redis && createRedisRateStore(redis), async () => {
        if (!local) return true;
        const { rows } = await pool.query<{ paused: boolean }>("select app.discovery_reads_paused() as paused");
        return rows[0]?.paused === false;
      });
      const qualify = createQualificationWorker(pool);
      let nextSchedule = 0;
      perform = async () => {
        if (Date.now() >= nextSchedule) {
          await discovery.schedule();
          if (local) await pool.query("select app.schedule_discovered_cv_recheck()");
          nextSchedule = Date.now() + 60_000;
        }
        const discovered = await discovery.runOne();
        return await qualify() || discovered;
      };
    } else if (data.WORKER_CAPABILITY === "reconcile" || data.WORKER_CAPABILITY === "poll_thread") {
      const settings = local || data.INTEGRATION_MODE === "fixture" ? undefined : readSettings(gmailSettings);
      let access;
      if (settings) {
        kms = new KMSClient({ region: settings.AWS_REGION, maxAttempts: 2 });
        access = {
          encryption: createTokenEncryption(createKmsDataKeys(kms), settings.OAUTH_KMS_KEY_ARN),
          exchange: createMailboxAccess({ clientId: settings.GOOGLE_CLIENT_ID, clientSecret: settings.GOOGLE_CLIENT_SECRET },
            "https://www.googleapis.com/auth/gmail.readonly"),
        };
      }
      if (localMail) {
        access = { encryption: localMail.encryption, exchange: createMailboxAccess(localMail, "https://www.googleapis.com/auth/gmail.readonly") };
      }
      if (data.WORKER_CAPABILITY === "poll_thread") {
        perform = createThreadPollWorker(pool, { access, read: access ? readGmailThread : async () => [], syntheticReply: local && !localMail });
      } else {
        const recovery = createReconciliationWorker(pool, { access, search: access ? searchSentApplication : async () => ({ result: local ? "sent_search_unavailable" : "sent_not_found" }) });
        let nextRecovery = 0;
        perform = async () => {
          if (Date.now() >= nextRecovery) {
            await recovery.recover();
            if (local) await pool.query("select app.expire_exhausted_jobs()");
            nextRecovery = Date.now() + 60_000;
          }
          return recovery.runOne();
        };
      }
    } else if (data.WORKER_CAPABILITY === "extract_reply") {
      const settings = local || data.INTEGRATION_MODE === "fixture" ? null : readSettings(modelSettings);
      const infer = localModel ? createLocalReplyExtraction(localModel)
        : settings ? createPrivateReplyExtraction(settings.MODEL_ENDPOINT, settings.AWS_REGION) : fixtureReply;
      perform = createReplyWorker(pool, infer);
    } else {
      let storage;
      if (local) {
        storage = localStorage("worker");
      } else {
        const settings = readSettings(storageSettings);
        secretManager = new SecretsManagerClient({ region: settings.AWS_REGION, maxAttempts: 2 });
        storage = createCandidateStorage({
          url: settings.SUPABASE_URL, publishableKey: settings.SUPABASE_PUBLISHABLE_KEY,
          secretRef: settings.STORAGE_IDENTITY_SECRET_REF, secretManager, purpose: "worker",
        });
      }
      if (data.WORKER_CAPABILITY === "tailoring") {
        const settings = local || data.INTEGRATION_MODE === "fixture" ? null : readSettings(modelSettings);
        const infer = localModel ? createLocalTailoring(localModel)
          : settings ? createPrivateTailoring(settings.MODEL_ENDPOINT, settings.AWS_REGION) : fixtureTailoring;
        perform = createTailoringWorker(pool, storage, infer);
      } else if (data.WORKER_CAPABILITY === "dispatch") {
        if (localMail) {
          const gmail = createGmailTransport(localMail);
          perform = createDispatchWorker(pool, {
            storage, allows: localMail.allows,
            send: gmail.send,
            access: { encryption: localMail.encryption, exchange: gmail.access },
          });
        } else if (data.INTEGRATION_MODE === "fixture") {
          perform = createDispatchWorker(pool, {
            storage, allows: recipient => recipient.endsWith(".test"), ...createFixtureGmail(),
            acceptsMailbox: local ? sender => sender === "candidate@workspace.test" : undefined,
          });
        } else {
          const google = readSettings(gmailSettings);
          const allowlist = data.INTEGRATION_MODE === "sandbox" ? new Set(readSettings(z.object({
            TEST_RECIPIENT_ALLOWLIST: z.string().transform(value => value.split(",").map(email => email.trim().toLowerCase()))
              .pipe(z.array(z.email()).min(1).max(100)),
          })).TEST_RECIPIENT_ALLOWLIST) : null;
          kms = new KMSClient({ region: google.AWS_REGION, maxAttempts: 2 });
          const gmail = createGmailTransport({ clientId: google.GOOGLE_CLIENT_ID, clientSecret: google.GOOGLE_CLIENT_SECRET });
          perform = createDispatchWorker(pool, {
            storage, allows: recipient => allowlist === null || allowlist.has(recipient.toLowerCase()), send: gmail.send,
            access: { encryption: createTokenEncryption(createKmsDataKeys(kms), google.OAUTH_KMS_KEY_ARN), exchange: gmail.access },
          });
        }
      } else if (maintenance) {
        const sweepCvs = createCvOrphanSweep(pool, storage);
        const sweepDocuments = createCvOrphanSweep(pool, storage, "document");
        perform = async () => {
          const results = await Promise.allSettled([sweepCvs(), sweepDocuments()]);
          if (results.some(result => result.status === "rejected")) {
            console.error("A private upload recovery operation could not finish.");
          }
          return results.some(result => result.status === "fulfilled" && result.value);
        };
      } else {
        const scanner = createClamScanner(process.env.CLAMSCAN_PATH || "clamscan");
        perform = data.WORKER_CAPABILITY === "check_document"
          ? createDocumentCheckJob(pool, storage, scanner) : createCvParseJob(pool, storage, scanner);
      }
    }

    while (!stopping.signal.aborted) {
      let ran = false;
      try { ran = await perform(); } catch {
        console.error("A scheduled worker operation could not finish.");
      }
      if (!ran && !stopping.signal.aborted) {
        await setTimeout(maintenance ? 30_000 : 2_000, undefined, { signal: stopping.signal }).catch(() => {});
      }
    }
  } finally {
    kms?.destroy();
    secretManager?.destroy();
    if (redis?.isOpen) redis.destroy();
    await pool.end();
  }
} catch {
  console.error("The worker could not initialize. Check its database and integration settings.");
  process.exitCode = 1;
}
