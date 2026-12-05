import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { readActionItems } from "./drawer-repository.js";
import { parseItemCommand, parseStatusCommand } from "./review-input.js";
import { assertReviewResult, readApplicationRow } from "./review-repository.js";
import { applicationId } from "./review-router.js";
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

  router.patch("/applications/:id/status", async (request, response) => {
    const id = applicationId(request.params.id);
    const owner = response.locals.candidate as CandidateIdentity;
    const { expected_version, status_override } = parseStatusCommand(request.body);
    const row = await run(owner, async db => {
      const { rows } = await db.query<{ result: string }>("select app.set_tracker_status($1,$2,$3) as result",
        [id, expected_version, status_override]);
      assertReviewResult(rows[0]?.result);
      return readApplicationRow(db, owner.userId, id);
    });
    response.json(row);
  });

  router.patch("/applications/:id/action-items/:item_id", async (request, response) => {
    const id = applicationId(request.params.id);
    const item = z.uuid().safeParse(request.params.item_id);
    const missing = () => new HttpError(404, "action_item_not_found", "This application action could not be found.");
    if (!item.success) throw missing();
    const owner = response.locals.candidate as CandidateIdentity;
    const { expected_version, done } = parseItemCommand(request.body);
    const result = await run(owner, async db => {
      const { rows } = await db.query<{ result: string }>("select app.set_tracker_item_done($1,$2,$3,$4) as result",
        [id, item.data, expected_version, done]);
      if (rows[0]?.result === "missing") throw missing();
      assertReviewResult(rows[0]?.result);
      const [updated] = await readActionItems(db, owner.userId, id, item.data);
      if (!updated) throw missing();
      return updated;
    });
    response.json(result);
  });
}
