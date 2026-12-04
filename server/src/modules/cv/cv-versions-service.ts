import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { readProfile } from "../profile/profile-repository.js";
import { activateCvVersion, hasCvVersion, listCvVersions, readCvVersion, toCvResponse } from "./cv-versions-repository.js";

export const cvNotFound = () => new HttpError(404, "cv_not_found", "This CV version could not be found.");
export const invalidCvCursor = () => new HttpError(400, "invalid_cursor", "This CV page cursor is invalid.");

export function createCvVersionsService(pool: Pick<Pool, "connect">) {
  const run = createCandidateTransaction(pool);
  return {
    list: (candidate: CandidateIdentity, anchor: string | null, limit: number) => run(candidate, async (db) => {
      if (anchor && !await hasCvVersion(db, candidate.userId, anchor)) throw invalidCvCursor();
      const rows = await listCvVersions(db, candidate.userId, anchor, limit + 1);
      const items = rows.slice(0, limit).map(toCvResponse);
      const last = items.at(-1);
      return { items, next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString("base64url") : null };
    }),
    detail: (candidate: CandidateIdentity, id: string) => run(candidate, async (db) => {
      const row = await readCvVersion(db, candidate.userId, id);
      if (!row) throw cvNotFound();
      return toCvResponse(row);
    }),
    activate: (candidate: CandidateIdentity, id: string, version: number) => run(candidate, async (db) => {
      const result = await activateCvVersion(db, id, version);
      if (result === "missing") throw cvNotFound();
      if (result === "not_ready") throw new HttpError(409, "cv_not_ready", "This CV is not ready to activate.");
      if (result !== "activated") throw new HttpError(409, "version_conflict", "This profile changed. Refresh and try again.");
      return readProfile(db, candidate.userId);
    }),
  };
}
