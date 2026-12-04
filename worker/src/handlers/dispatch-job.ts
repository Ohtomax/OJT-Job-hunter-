import { createHash } from "node:crypto";
import {
  hasResolvedLetterInstructions, hasUnsupportedAttachment, postedRecipient, postedSubject,
} from "@ojt-job-hunter/domain";
import type { CandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import type { TokenEncryption } from "@ojt-job-hunter/server/token-envelope";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { artifactSchema, buildApplicationMessage } from "../adapters/application-message.js";
import { GmailReauthorization, type SendOutcome } from "../adapters/gmail-send.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const optionalText = z.string().nullish();
const contextSchema = z.object({
  user_id: z.uuid(), application_id: z.uuid(), draft_id: z.uuid(), mailbox_id: z.uuid(), mailbox_version: z.string().regex(/^\d+$/),
  sender: z.email(), recipient: z.string().nullable(), subject: z.string().nullable(), body: z.string().nullable(), letter: z.string().nullable(),
  draft_created_at: z.string(), rfc_message_id: z.string(), full_name: z.string().nullable(),
  posting: z.object({ title: z.string(), description: z.string(), subject_template: optionalText, recruiter_email: optionalText,
    cover_letter_required: z.boolean().nullish(), instructions: z.object({ recipient_excerpt: optionalText, subject_excerpt: optionalText,
      letter_excerpt: optionalText, reference_number: optionalText, letter_format: z.enum(["inline", "pdf"]).nullish() }) }),
  artifacts: z.array(artifactSchema).min(1).max(2),
});
const leasePayload = z.object({ application_id: z.uuid(), application_version: z.int().positive(), draft_id: z.uuid() });
type DispatchContext = z.infer<typeof contextSchema>;
type PreflightReason = "gmail_reauth" | "artifact_unavailable" | "review_unresolved" | "sandbox_recipient_blocked" | "dispatch_preflight_unavailable";
interface DispatchLease extends JobLease { payload: unknown }

interface DispatchOptions {
  storage: CandidateStorage;
  allows(recipient: string): boolean;
  send(access: string, message: Buffer): Promise<SendOutcome>;
  access?: { encryption: TokenEncryption; exchange(refresh: Uint8Array, expectedMailbox: string): Promise<string> };
}

interface EncryptedGrant {
  token_ciphertext: Buffer;
  wrapped_key: Buffer;
  kms_key_ref: string;
  nonce: Buffer;
  auth_tag: Buffer;
  crypto_version: number;
}

async function findGrant(db: PoolClient, context: DispatchContext): Promise<EncryptedGrant> {
  const { rows } = await db.query<EncryptedGrant>(`select token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version
    from app.gmail_connections where user_id=$1 and id=$2 and version=$3 and state='connected'`,
  [context.user_id, context.mailbox_id, context.mailbox_version]);
  if (!rows[0]) throw new GmailReauthorization();
  return rows[0];
}

function digest(bytes: Buffer) { return createHash("sha256").update(bytes).digest(); }

function validContent(context: DispatchContext) {
  const { posting, recipient, subject, body } = context;
  const mandatory = posting.subject_template != null || Boolean(posting.instructions.subject_excerpt);
  const inline = posting.cover_letter_required && posting.instructions.letter_format === "inline";
  const bodyLines = new Set(body?.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const letterLines = context.letter?.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return Boolean(recipient && recipient === postedRecipient(posting) && subject && body?.trim()
    && hasResolvedLetterInstructions(posting) && !hasUnsupportedAttachment(posting)
    && (!inline || (letterLines?.length && letterLines.every(line => bodyLines.has(line))))
    && (!mandatory || subject === postedSubject(posting, context.full_name)));
}

export function createDispatchWorker(pool: Pick<Pool, "connect" | "query">, options: DispatchOptions) {
  return async function runOne() {
    const { rows } = await pool.query<DispatchLease>("select job_id,lease_token,payload from app.claim_job('dispatch',180)");
    const job = rows[0];
    if (!job) return false;
    const run = leaseTransaction(pool, job);
    if (!leasePayload.safeParse(job.payload).success) {
      await run(db => db.query("select app.finish_job($1,$2,'dispatch_invalid_payload',null)", [job.job_id, job.lease_token]));
      return true;
    }

    const defer = async (reason: PreflightReason, context?: DispatchContext) => run(db => db.query(
      "select app.defer_unready_dispatch($1,$2,$3)", [reason, context?.mailbox_id ?? null, context?.mailbox_version ?? null],
    ));
    let context: DispatchContext | undefined;
    let sealed: { dispatch_id: string; attempt_no: number } | undefined;
    let raw: Buffer | undefined;
    let accessToken = "fixture";
    try {
      const actor = await options.storage();
      const opened = await run(async db => (await db.query<{ context: unknown }>("select app.open_dispatch($1) as context", [actor.id])).rows[0]?.context);
      if (!opened) return true;
      const parsed = contextSchema.safeParse(opened);
      if (!parsed.success) { await defer("review_unresolved"); return true; }
      context = parsed.data;
      const { posting, recipient, subject, body, artifacts } = context;
      if (!recipient || !subject || !body || !validContent(context)) { await defer("review_unresolved"); return true; }
      if (!options.allows(recipient)) { await defer("sandbox_recipient_blocked"); return true; }
      if (artifacts[0].kind !== "cv" || (artifacts[1] && artifacts[1].kind !== "cover_letter")
        || (posting.cover_letter_required && (!context.letter || (posting.instructions.letter_format !== "inline" && !artifacts[1])))) {
        await defer("artifact_unavailable"); return true;
      }

      const attachments = [];
      for (const artifact of artifacts) {
        const contents = await actor.download(artifact.object_key, artifact.size_bytes);
        if (contents.length !== artifact.size_bytes || digest(contents).toString("hex") !== artifact.sha256) {
          await defer("artifact_unavailable"); return true;
        }
        attachments.push({ artifact, contents });
      }
      try {
        raw = buildApplicationMessage({ from: context.sender, to: recipient, subject, text: body,
          messageId: context.rfc_message_id, draftCreatedAt: context.draft_created_at, attachments });
      } catch { await defer("review_unresolved"); return true; }

      if (options.access) {
        const current = context;
        const grant = await run(db => findGrant(db, current));
        const refresh = await options.access.encryption.open({ ciphertext: grant.token_ciphertext, wrappedKey: grant.wrapped_key,
          keyRef: grant.kms_key_ref, nonce: grant.nonce, authTag: grant.auth_tag, version: grant.crypto_version },
        { userId: current.user_id, recordId: current.mailbox_id, purpose: "gmail_refresh" });
        try { accessToken = await options.access.exchange(refresh, current.sender); }
        finally { refresh.fill(0); }
      }

      const current = context;
      const payloadHash = digest(raw);
      sealed = await run(async db => {
        const { rows } = await db.query<{ admission: { result: string; dispatch_id: string; attempt_no: number; rfc_message_id: string } }>(
          "select app.admit_dispatch($1,$2,$3::jsonb,$4) as admission", [current.mailbox_id, current.mailbox_version, JSON.stringify(artifacts), payloadHash],
        );
        const result = rows[0].admission;
        if (result.result === "stale") {
          await db.query("select app.defer_unready_dispatch('dispatch_preflight_unavailable',null,null)");
        }
        if (result.result !== "admitted") return undefined;
        if (result.rfc_message_id !== current.rfc_message_id) throw new Error("Sealed message identity changed.");
        const bound = await db.query<{ ok: boolean }>("select app.bind_dispatch_claim($1,$2) as ok", [result.dispatch_id, result.attempt_no]);
        if (!bound.rows[0]?.ok) throw new Error("Dispatch claim changed.");
        return result;
      });
    } catch (error) {
      await defer(error instanceof GmailReauthorization ? "gmail_reauth" : "dispatch_preflight_unavailable", context);
      return true;
    }

    if (!sealed || !raw) return true;
    const outcome = await options.send(accessToken, raw).catch((): SendOutcome => ({ kind: "unknown" }));
    const args = [sealed.dispatch_id, sealed.attempt_no, outcome.kind,
      outcome.kind === "accepted" ? outcome.messageId : null, outcome.kind === "accepted" ? outcome.threadId : null,
      outcome.kind === "nonaccepted" ? outcome.reason : null, outcome.kind === "nonaccepted" ? outcome.retrySeconds : null];
    const persist = () => run(db => db.query("select app.finish_dispatch($1,$2,$3,$4,$5,$6,$7)", args));
    // Retry only the database receipt write. A restarted claimant reconciles if both writes fail.
    try { await persist(); } catch { await persist(); }
    return true;
  };
}
