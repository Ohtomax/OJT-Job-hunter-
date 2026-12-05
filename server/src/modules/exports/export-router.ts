import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Router } from "express";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { parseTrackerExport } from "../applications/tracker-query.js";
import { encodeApplicationCsv, encodeApplicationXlsx, exportLimit, readExportRows } from "./application-export.js";

export function mountApplicationExport(router: Router, pool: Pick<Pool, "connect">) {
  const run = createCandidateTransaction(pool);
  const unavailable = () => new HttpError(503, "export_unavailable", "The tracker export is temporarily unavailable.");
  router.get("/exports/applications", async (request, response) => {
    const owner = response.locals.candidate as CandidateIdentity;
    const { query, format } = parseTrackerExport(request.query);
    const rows = await run(owner, db => readExportRows(db, owner.userId, query)).catch(() => { throw unavailable(); });
    if (rows.length > exportLimit) throw new HttpError(422, "export_limit_exceeded", "Narrow your filters to export at most 10,000 applications.");
    let file: Buffer;
    try {
      file = format === "csv" ? encodeApplicationCsv(rows) : await encodeApplicationXlsx(rows);
    } catch {
      throw unavailable();
    }
    response.attachment(`applications.${format}`);
    response.setHeader("Cache-Control", "no-store, no-transform");
    response.setHeader("Content-Type", format === "csv" ? "text/csv; charset=utf-8"
      : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Length", file.length);
    await pipeline(Readable.from([file]), response);
  });
}
