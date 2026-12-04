import { resolve } from "node:path";
import { z } from "zod";
import { createDatabasePool } from "../integrations/database.js";
import { createSupabaseAuthenticator } from "../middleware/candidate-auth.js";
import { createApp } from "./app.js";

const config = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  DATABASE_CA_FILE: z.string().trim().min(1),
  SUPABASE_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z.string().trim().min(1),
  SUPABASE_JWT_AUDIENCE: z.literal("authenticated"),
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
  const authenticate = createSupabaseAuthenticator({
    supabaseUrl: data.SUPABASE_URL,
    supabasePublishableKey: data.SUPABASE_PUBLISHABLE_KEY,
    audience: data.SUPABASE_JWT_AUDIENCE,
  });
  const listener = createApp({ pool, authenticate }).listen(data.PORT);
  listener.once("error", () => {
    console.error("The API could not listen on its configured port.");
    void pool.end().finally(() => { process.exitCode = 1; });
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => listener.close(() => { void pool.end(); }));
  }
} catch {
  console.error("The API could not initialize. Check DATABASE_URL and DATABASE_CA_FILE.");
  process.exitCode = 1;
}
