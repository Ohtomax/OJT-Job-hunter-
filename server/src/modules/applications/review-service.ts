import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { applicationFileLimits } from "@ojt-job-hunter/domain";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage, CandidateStorageActor } from "../../integrations/candidate-storage.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import { renderLetterPdf, UnsupportedLetterText } from "../../integrations/letter-pdf.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { Approval, DraftPatch } from "./review-input.js";
import { prepareReviewEdit, requiresReviewPdf, verifyApprovalContent } from "./review-content.js";
import {
  assertReviewResult, readApplicationDraft, readApplicationRow, readReviewContext, readReviewFiles, reserveReviewPdf,
} from "./review-repository.js";

const maxLetterBytes = 1024 * 1024;
const hash = (contents: Buffer) => createHash("sha256").update(contents).digest();
const unavailable = () => new HttpError(503, "artifact_unavailable", "Private application files are temporarily unavailable.");

async function getStorage(storage: CandidateStorage | undefined): Promise<CandidateStorageActor> {
  if (!storage) throw unavailable();
  try { return await storage(); } catch { throw unavailable(); }
}

export function createApplicationReview(pool: Pick<Pool, "connect">, storage?: CandidateStorage) {
  const run = createCandidateTransaction(pool);

  function transition(candidate: CandidateIdentity, id: string, version: number, action: "close" | "portal_submission") {
    return run(candidate, async db => {
      const command = action === "close" ? "select app.close_candidate_application($1,$2) as result"
        : "select app.record_portal_submission($1,$2) as result";
      const { rows } = await db.query<{ result: string }>(command, [id, version]);
      assertReviewResult(rows[0]?.result);
      return readApplicationRow(db, candidate.userId, id);
    });
  }

  return {
    async edit(candidate: CandidateIdentity, id: string, change: DraftPatch,
      finalize?: (db: PoolClient, draft: string, sourceHash: string) => Promise<void>) {
      const version = change.expected_version;
      const context = await run(candidate, db => readReviewContext(db, id, version, "edit", { source: change.selected_source_id }));
      const packet = prepareReviewEdit(context, change);
      const draft = randomUUID();
      let sha256: Buffer | null = null;
      let size: number | null = null;
      if (requiresReviewPdf(context.source) && packet.cover_letter_text) {
        let bytes: Buffer;
        try { bytes = await renderLetterPdf(packet.cover_letter_text); }
        catch (error) {
          if (error instanceof UnsupportedLetterText) throw new HttpError(422, "invalid_letter_text", "Some cover-letter characters are unavailable in the PDF fonts.");
          throw unavailable();
        }
        if (bytes.length > maxLetterBytes) throw new HttpError(422, "invalid_letter_text", "The generated cover-letter PDF exceeds the file size limit.");
        const actor = await getStorage(storage);
        const path = await run(candidate, db => reserveReviewPdf(db, id, version, context.source, draft, actor.id));
        if (!path) assertReviewResult("version");
        try {
          await actor.upload(path!, bytes, "application/pdf");
          const verified = await actor.download(path!, maxLetterBytes);
          const digest = hash(bytes);
          if (verified.length !== bytes.length || !digest.equals(hash(verified))) throw unavailable();
          sha256 = digest;
          size = bytes.length;
        } catch { throw unavailable(); }
      }
      return run(candidate, async db => {
        const { rows } = await db.query<{ result: string }>("select app.save_candidate_draft($1,$2,$3,$4,$5,$6,$7,$8,$9) as result",
          [id, version, context.source.id, draft, context.full_name, context.source.content_hash, packet, sha256, size]);
        assertReviewResult(rows[0]?.result);
        if (finalize) await finalize(db, draft, context.source.content_hash);
        return { application: await readApplicationRow(db, candidate.userId, id),
          draft: await readApplicationDraft(db, candidate.userId, id, draft) };
      });
    },

    async approve(candidate: CandidateIdentity, id: string, command: Approval) {
      const { expected_version: version, draft_id: draft, confirm_distinct_vacancy: distinct } = command;
      const context = await run(candidate, db => readReviewContext(db, id, version, "approve", { draft }));
      if (context.requires_distinct_vacancy && distinct !== true) assertReviewResult("distinct");
      verifyApprovalContent(context);
      const actor = await getStorage(storage);
      const assets = await run(candidate, db => readReviewFiles(db, id, version, draft, actor.id));
      if (assets.length === 0) {
        await run(candidate, db => readReviewContext(db, id, version, "approve", { draft }));
        assertReviewResult("files");
      }
      const expectedFiles = (context.draft?.letter_size ? 2 : 1) + (context.draft?.document_count ?? 0);
      if (assets.length !== expectedFiles) assertReviewResult("files");
      if (assets.reduce((total, asset) => total + Number(asset.byte_size), 0) > applicationFileLimits.decodedBytes) {
        assertReviewResult("invalid_documents");
      }
      for (const asset of assets) {
        const size = Number(asset.byte_size);
        let bytes: Buffer;
        try { bytes = await actor.download(asset.object_key, size); }
        catch { throw unavailable(); }
        if (bytes.length !== size || !hash(bytes).equals(asset.sha256)) assertReviewResult("files");
      }

      return run(candidate, async db => {
        const { rows } = await db.query<{ result: string }>("select app.approve_candidate_draft($1,$2,$3,$4,$5,$6) as result",
          [id, version, draft, distinct ?? false, context.source.content_hash, context.full_name]);
        assertReviewResult(rows[0]?.result);
        return readApplicationRow(db, candidate.userId, id);
      });
    },

    close(candidate: CandidateIdentity, id: string, version: number) {
      return transition(candidate, id, version, "close");
    },

    recordPortalSubmission(candidate: CandidateIdentity, id: string, version: number) {
      return transition(candidate, id, version, "portal_submission");
    },
  };
}
