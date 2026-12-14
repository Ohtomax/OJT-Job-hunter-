import type { Pool } from "pg";
import { z } from "zod";
import { defaultLeadFilters, filtersSchema, leadModules } from "@ojt-job-hunter/server/lead-input";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";
import { assessLead, draftLead } from "./lead-matching.js";

const leadSchema = z.object({
  module: leadModules, title: z.string(), excerpt: z.string().nullable(), skills: z.array(z.string()),
  contact_instruction: z.enum(["proposal", "public_reply", "private_reply", "blocked", "unspecified"]).nullable(),
  availability: z.enum(["open", "closed", "unknown"]), expires_at: z.string().nullable(), posted_at: z.string().nullable(),
  budget_currency: z.string().nullable(), budget_basis: z.enum(["fixed", "hourly"]).nullable(),
  budget_min: z.string().nullable(), budget_max: z.string().nullable(), filters: z.record(z.string(), z.unknown()),
  review_flags: z.array(z.string()).default([]),
});

export function createLeadEvaluationWorker(pool: Pick<Pool, "connect" | "query">, endpoint?: string) {
  const suggest = endpoint ? createLocalLeadSuggestion(endpoint) : undefined;
  let next = 0;
  return async () => {
    if (Date.now() >= next) {
      next = Date.now() + 60_000;
      await pool.query("select app.schedule_lead_evaluation()");
    }
    const claim = (await pool.query<JobLease>("select * from app.claim_job('evaluate_lead',90)")).rows[0];
    if (!claim) return false;
    const run = leaseTransaction(pool, claim);
    const finish = (reason: string | null, retryAt: Date | null = null) => run(db =>
      db.query("select app.finish_job($1,$2,$3,$4)", [claim.job_id, claim.lease_token, reason, retryAt]));
    try {
      const evidence = await run(async db => (await db.query<{ evidence: unknown }>(
        "select app.open_lead_evaluation() as evidence")).rows[0]?.evidence);
      if (!evidence) {
        await finish(null);
        return true;
      }
      const parsed = leadSchema.safeParse(evidence);
      const preferences = parsed.success ? filtersSchema.safeParse({ ...defaultLeadFilters, ...parsed.data.filters }) : null;
      if (!parsed.success || !preferences?.success) {
        await finish("invalid_lead_evidence");
        return true;
      }
      const assessment = assessLead(parsed.data, preferences.data);
      if (parsed.data.review_flags.includes("possible_cross_post") && assessment.decision !== "excluded") {
        assessment.decision = "review";
        assessment.priority = 0;
        assessment.reviewFlags.push("possible_cross_post");
      }
      const draft = await draftLead(parsed.data, assessment, suggest);
      await run(db => db.query("select app.commit_lead_evaluation($1,$2,$3,$4,$5)", [
        assessment.decision, assessment.priority, assessment.reasons, assessment.reviewFlags, draft,
      ]));
    } catch {
      await finish("lead_evaluation_retry", new Date(Date.now() + 30_000));
    }
    return true;
  };
}

function createLocalLeadSuggestion(input: string) {
  const endpoint = new URL(input);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.hostname !== "127.0.0.1"
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("The lead model endpoint must be local.");
  }
  return async (evidence: { excerpt: string; deliverable: string }) => {
    const result = await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "lead_draft_v1", input: evidence }),
      redirect: "error", signal: AbortSignal.timeout(3_000),
    });
    if (!result.ok || !result.body) {
      await result.body?.cancel();
      return null;
    }
    const reader = result.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (size <= 2_048) {
        const { done, value } = await reader.read();
        if (done) {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          const answer = z.strictObject({ question: z.string().max(180).nullable() }).safeParse(body);
          return answer.success ? answer.data.question : null;
        }
        chunks.push(value);
        size += value.byteLength;
      }
      return null;
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
}
