import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createClient, type Session } from "@supabase/supabase-js";
import { z } from "zod";

export interface CandidateStorageActor {
  id: string;
  upload(key: string, contents: Buffer, mediaType: string): Promise<void>;
  download(key: string, maxBytes: number): Promise<Buffer>;
  remove(key: string): Promise<void>;
}

export type CandidateStorage = () => Promise<CandidateStorageActor>;

const storageCredentials = z.object({ email: z.email(), password: z.string().min(1) });

export function createCandidateStorage(options: {
  url: string;
  publishableKey: string;
  secretRef: string;
  secretManager: SecretsManagerClient;
  purpose: "api" | "worker";
}): CandidateStorage {
  const client = createClient(options.url, options.publishableKey, {
    auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: false },
  });
  let validSession: Session | undefined;
  let starting: Promise<Session> | undefined;
  async function authenticate(): Promise<Session> {
    const secret = await options.secretManager.send(new GetSecretValueCommand({ SecretId: options.secretRef }));
    const credentials = storageCredentials.parse(JSON.parse(secret.SecretString ?? ""));
    const { data, error } = await client.auth.signInWithPassword(credentials);
    if (error || !data.session || data.session.user.app_metadata.ojt_storage_role !== options.purpose) {
      throw new Error("Storage workload authorization failed.");
    }
    return data.session;
  }

  return async () => {
    if (!validSession || (validSession.expires_at ?? 0) * 1_000 <= Date.now() + 30_000) {
      starting ??= authenticate().finally(() => { starting = undefined; });
      validSession = await starting;
    }
    const session = validSession;
    async function objectRequest(method: "POST" | "GET" | "DELETE", key: string, body?: Buffer, type?: string) {
      const path = key.split("/").map(encodeURIComponent).join("/");
      const authenticated = method === "GET" ? "authenticated/" : "";
      const remote = await fetch(new URL(`/storage/v1/object/${authenticated}candidate-files/${path}`, options.url), {
        method,
        headers: {
          apikey: options.publishableKey, Authorization: `Bearer ${session.access_token}`,
          ...(type ? { "Content-Type": type, "x-upsert": "false" } : {}),
        },
        body: body ? new Uint8Array(body) : undefined,
        redirect: "error", signal: AbortSignal.timeout(30_000),
      });
      if (!remote.ok && !(method === "DELETE" && remote.status === 404)) {
        await remote.body?.cancel();
        throw new Error("Private Storage operation failed.");
      }
      return remote;
    }
    return {
      id: session.user.id,
      async upload(key, contents, type) { await (await objectRequest("POST", key, contents, type)).body?.cancel(); },
      async remove(key) { await (await objectRequest("DELETE", key)).body?.cancel(); },
      async download(key, maxBytes) {
        const response = await objectRequest("GET", key);
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Private Storage returned no file.");
        const parts: Buffer[] = [];
        let size = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) return Buffer.concat(parts, size);
            size += next.value.length;
            if (size > maxBytes) throw new Error("Private Storage file exceeds the allowed size.");
            parts.push(Buffer.from(next.value));
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    };
  };
}
