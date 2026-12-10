import { z } from "zod";
import { createCandidateStorage } from "./candidate-storage.js";
import { createLocalDataKeys } from "./local-data-keys.js";
import { createTokenEncryption } from "../modules/gmail/token-envelope.js";

export function localStorage(purpose: "api" | "worker") {
  const { LOCAL_STORAGE_ORIGIN, SUPABASE_PUBLISHABLE_KEY, LOCAL_STORAGE_EMAIL, LOCAL_STORAGE_PASSWORD } = z.object({
    LOCAL_STORAGE_ORIGIN: z.url().refine(value => /^http:\/\/127\.0\.0\.1:\d+$/.test(value)),
    SUPABASE_PUBLISHABLE_KEY: z.string().min(1),
    LOCAL_STORAGE_EMAIL: z.email(),
    LOCAL_STORAGE_PASSWORD: z.string().min(16),
  }).parse(process.env);
  return createCandidateStorage({
    url: LOCAL_STORAGE_ORIGIN, publishableKey: SUPABASE_PUBLISHABLE_KEY, purpose,
    credentials: { email: LOCAL_STORAGE_EMAIL, password: LOCAL_STORAGE_PASSWORD },
  });
}

export function localGmail() {
  const mode = process.env.INTEGRATION_MODE;
  if (mode !== "sandbox" && mode !== "production") return undefined;
  const settings = z.object({
    GOOGLE_CLIENT_ID: z.string().min(1),
    GOOGLE_CLIENT_SECRET: z.string().min(1),
    LOCAL_MAIL_KEYS: z.string().transform(value => JSON.parse(value) as unknown)
      .pipe(z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/))),
    LOCAL_MAIL_KEY_REF: z.string().min(1),
  }).parse(process.env);
  const keys = new Map(Object.entries(settings.LOCAL_MAIL_KEYS).map(([ref, key]) => [ref, Buffer.from(key, "hex")]));
  if (!keys.has(settings.LOCAL_MAIL_KEY_REF)) throw new Error("The active local credential key is unavailable.");
  const allowlist = mode === "sandbox" ? new Set(z.string()
    .transform(value => value.split(",").map(item => item.trim().toLowerCase()))
    .pipe(z.array(z.email()).min(1).max(100)).parse(process.env.TEST_RECIPIENT_ALLOWLIST)) : null;
  return {
    mode: mode === "sandbox" ? "sandbox" as const : "live" as const,
    clientId: settings.GOOGLE_CLIENT_ID, clientSecret: settings.GOOGLE_CLIENT_SECRET,
    allows(recipient: string) {
      const address = recipient.toLowerCase();
      return allowlist?.has(address) ?? !address.endsWith(".test");
    },
    encryption: createTokenEncryption(createLocalDataKeys(keys), settings.LOCAL_MAIL_KEY_REF),
  };
}
