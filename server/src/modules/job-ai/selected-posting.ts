import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { directJobLink } from "../../integrations/source-catalog.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { assess, assessmentInput, assessmentInstructions } from "./assessment.js";
import { cvExcerpts, safeText } from "./search-session.js";

const label = z.string().trim().min(1).max(255).refine(safeText);
const submission = z.strictObject({
  board: z.enum(["linkedin", "jobstreet"]), url: z.string().max(160), title: label, company: label,
  location: label.nullable(), description: z.string().trim().min(30).max(12000),
  consent: z.literal(true), cv: z.uuid(),
  evidence: z.array(z.string().max(340)).min(1).max(30).refine(items => new Set(items).size === items.length),
});
const invalid = () => new HttpError(422, "invalid_selected_job", "Check the posting, selected evidence and sharing permission.");
const stale = () => new HttpError(409, "selected_job_changed", "Check your active CV, ChatGPT connection and discovery controls.");

// A selected tab is untrusted input. This route has no discovery or application writes.
export function mountSelectedPosting(router: Router, pool: Pick<Pool, "connect">, plan?: ChatgptPlan) {
  const tx = createCandidateTransaction(pool);
  router.post("/job-ai/selected", async (request, response) => {
    const parsed = submission.safeParse(request.body);
    if (!parsed.success) throw invalid();
    const job = parsed.data;
    if (directJobLink(job.board, job.url) !== job.url
        || /no longer accepting applications|this job has expired/i.test(job.description)) throw invalid();
    const identity = response.locals.candidate as CandidateIdentity;
    const read = () => tx(identity, async db => {
      const profile = (await db.query<{ cv: unknown; full_name: string | null }>(
        `select c.structured_cv as cv,p.full_name from app.profiles p join app.cv_versions c
         on c.user_id=p.user_id and c.id=p.active_cv_version_id
         where p.user_id=app.current_workspace() and c.id=$1 and c.parse_state='ready'
           and not (app.get_automation_settings()).discovery_paused`, [job.cv])).rows[0];
      if (!profile || !plan?.connected(identity.userId)) throw stale();
      const available = cvExcerpts(profile.cv, profile.full_name);
      if (!job.evidence.every(text => available.includes(text))) throw stale();
      return profile;
    });
    if (!plan) throw stale();
    const profile = await read();
    const context = { ...profile, baseline: null, requires_distinct_vacancy: false,
      source: { application_method: "external_portal" as const, instructions: {},
        title: job.title, company: job.company, description: job.description } };
    const input = assessmentInput(context, job, job.location);
    if (!input) throw invalid();
    const raw = await plan.generate(identity.userId, assessmentInstructions, input);
    if ((await read()).full_name !== profile.full_name) throw stale();
    const result = assess(raw, input, context);
    if (!result) throw new HttpError(422, "insufficient_support", "No verified CV match for a letter. Choose different evidence.");
    response.set("Cache-Control", "no-store").json({ findings: result.findings, letter: result.cover_letter });
  });
}
