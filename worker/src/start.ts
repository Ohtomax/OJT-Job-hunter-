import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createCandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import { createCvOrphanSweep } from "@ojt-job-hunter/server/cv-orphan-sweep";
import { createDatabasePool } from "@ojt-job-hunter/server/database";
import { z } from "zod";
import { createClamScanner } from "./handlers/cv-document.js";
import { createCvParseJob } from "./handlers/cv-parse-job.js";

const environment = z.object({
  SUPABASE_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z.string().trim().min(1),
  STORAGE_IDENTITY_SECRET_REF: z.string().trim().min(1),
  AWS_REGION: z.string().trim().min(1),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  DATABASE_CA_FILE: z.string().trim().min(1),
  WORKER_CAPABILITY: z.enum(["parse_cv", "storage_maintenance"]).default("parse_cv"),
  CLAMSCAN_PATH: z.string().trim().optional(),
}).safeParse(process.env);
if (!environment.success) {
  for (const issue of environment.error.issues) console.error(`Invalid worker setting: ${String(issue.path[0])}`);
  process.exit(1);
}

const data = environment.data;
try {
  const pool = createDatabasePool(data.DATABASE_URL, resolve(process.env.INIT_CWD || process.cwd(), data.DATABASE_CA_FILE));
  pool.on("error", () => console.error("A worker database connection became unavailable."));
  const secretManager = new SecretsManagerClient({ region: data.AWS_REGION, maxAttempts: 2 });
  const storage = createCandidateStorage({
    url: data.SUPABASE_URL, publishableKey: data.SUPABASE_PUBLISHABLE_KEY,
    secretRef: data.STORAGE_IDENTITY_SECRET_REF, secretManager, purpose: "worker",
  });
  const maintenance = data.WORKER_CAPABILITY === "storage_maintenance";
  const perform = maintenance
    ? createCvOrphanSweep(pool, storage)
    : createCvParseJob(pool, storage, createClamScanner(data.CLAMSCAN_PATH || "clamscan"));

  const stopping = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stopping.abort());
  try {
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
    secretManager.destroy();
    await pool.end();
  }
} catch {
  console.error("The worker could not initialize. Check DATABASE_URL and DATABASE_CA_FILE.");
  process.exitCode = 1;
}
