import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { createRuleService, invalidRuleCursor } from "./rule-service.js";
import { parseRuleCreate, parseRulePatch } from "./rule-validator.js";

const listQuery = z.strictObject({
  cursor: z.string().max(100).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).optional(),
});
const ruleId = z.uuid();

export function mountRules(router: Router, pool: Pick<Pool, "connect">) {
  const service = createRuleService(pool);
  router.get("/rules", async (request, response) => {
    const query = listQuery.safeParse(request.query);
    if (!query.success) throw new HttpError(422, "invalid_rule_query", "Use a page size from 1 to 100.");
    let anchor: string | null = null;
    if (query.data.cursor !== undefined) {
      const buffer = Buffer.from(query.data.cursor, "base64url");
      const id = ruleId.safeParse(buffer.toString("utf8"));
      if (!id.success || buffer.toString("base64url") !== query.data.cursor) throw invalidRuleCursor();
      anchor = id.data;
    }
    response.json(await service.list(response.locals.candidate as CandidateIdentity, anchor, query.data.limit ?? 50));
  });
  router.post("/rules", async (request, response) => {
    const { id, settings } = parseRuleCreate(request.body);
    const result = await service.create(response.locals.candidate as CandidateIdentity, id, settings);
    response.status(result.created ? 201 : 200).json(result.rule);
  });
  router.patch("/rules/:id", async (request, response) => {
    const id = ruleId.safeParse(request.params.id);
    if (!id.success) throw new HttpError(404, "rule_not_found", "This rule could not be found.");
    response.json(await service.patch(response.locals.candidate as CandidateIdentity, id.data, parseRulePatch(request.body)));
  });
}
