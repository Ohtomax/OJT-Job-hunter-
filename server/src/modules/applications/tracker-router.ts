import type { Router } from "express";
import type { Pool } from "pg";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { decodeTrackerCursor, encodeTrackerCursor, parseTrackerPage, trackerScope } from "./tracker-query.js";
import { readTrackerPage } from "./tracker-repository.js";

export function mountTracker(router: Router, pool: Pick<Pool, "connect">) {
  const run = createCandidateTransaction(pool);
  router.get("/applications", async (request, response) => {
    const owner = response.locals.candidate as CandidateIdentity;
    const { query, limit, cursor } = parseTrackerPage(request.query);
    const scope = trackerScope(owner.userId, query);
    const anchor = decodeTrackerCursor(cursor, scope);
    const rows = await run(owner, db => readTrackerPage(db, owner.userId, query, anchor, limit));
    const page = rows.slice(0, limit);
    response.json({ items: page.map(row => row.payload),
      next_cursor: rows.length > limit ? encodeTrackerCursor(scope, page[page.length - 1].id) : null });
  });
}
