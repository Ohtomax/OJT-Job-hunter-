import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage, CandidateStorageActor } from "../../integrations/candidate-storage.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { provisionProfile } from "../profile/profile-repository.js";
import { authorizeCvUploadCleanup, findCvUpload, recordCvUpload, reserveCvUpload } from "./cv-upload-repository.js";
import type { CvUpload } from "./cv-upload-validator.js";

function conflict() {
  return new HttpError(409, "id_conflict", "This CV ID already belongs to a different upload.");
}

export function createCvUploadService(pool: Pick<Pool, "connect">, storage: CandidateStorage) {
  const run = createCandidateTransaction(pool);
  return async (owner: CandidateIdentity, cv: CvUpload) => {
    const fileHash = createHash("sha256").update(cv.bytes).digest();
    const requestHash = createHash("sha256")
      .update(JSON.stringify([cv.filename, cv.contentType, fileHash.toString("hex")])).digest();
    const attempt = randomUUID();
    let written = false;
    let durable = false;
    let actor: CandidateStorageActor | undefined;
    try {
      const existing = await run(owner, async (db) => {
        await provisionProfile(db);
        return findCvUpload(db, owner.userId, cv.id);
      });
      if (existing) {
        if (!existing.digest.equals(requestHash)) throw conflict();
        return { created: false, cv: existing.cv };
      }
      actor = await storage();
      const uploadActor = actor;
      const key = await run(owner, db => reserveCvUpload(db, cv, attempt, uploadActor.id));
      await actor.upload(key, cv.bytes, cv.contentType);
      written = true;
      const result = await run(owner, async (db) => {
        const created = await recordCvUpload(db, cv, attempt, fileHash, requestHash);
        const errorSafeRow = await findCvUpload(db, owner.userId, cv.id);
        if (!errorSafeRow) throw new Error("The CV row was unavailable after finalization.");
        return { created, ...errorSafeRow };
      });
      durable = result.created;
      if (!result.digest.equals(requestHash)) throw conflict();
      return { created: result.created, cv: result.cv };
    } catch (cause) {
      if (cause instanceof HttpError) throw cause;
      throw new HttpError(503, "upload_unavailable", "The upload could not be completed. Retry using the same CV ID.");
    } finally {
      if (written && !durable && actor) {
        try {
          const orphan = await run(owner, db => authorizeCvUploadCleanup(db, attempt));
          if (orphan) await actor.remove(orphan);
        } catch {
          // The persisted create grant identifies this exact object for recovery.
        }
      }
    }
  };
}
