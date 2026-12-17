import { normalizePhrase } from "@ojt-job-hunter/domain";
import type { Pool } from "pg";
import type { SearchRun } from "./search-session.js";

export const deadline = (run: SearchRun) => run.started + run.searches * 3_600_000;

type Posting = {
  platform: string; title: string; description: string; location: string | null;
  first_seen_at: Date; job_ai_run: string | null; match_score: number; availability: string;
};

export function applicationBlock(run: SearchRun, row: Posting) {
  if (row.job_ai_run !== run.id || row.first_seen_at.getTime() < run.started) return "previously_seen";
  if (!["linkedin", "jobstreet"].includes(row.platform) || row.availability !== "open"
    || row.match_score < Math.max(70, run.rule.min_match_score)) return "outside_scope";
  const role = normalizePhrase(row.title);
  const place = normalizePhrase(row.location ?? "");
  if (!/\b(?:philippines|ph)\b/.test(place)
      || !/\b(?:web(?:site)?|front ?end|back ?end|full ?stack|wordpress|shopify|react|laravel|php|javascript)\b.*\b(?:developers?|engineers?|programmers?)\b/.test(role)
      || /\b(?:full ?time|interns?|internships?|ojt|on the job training)\b/.test(normalizePhrase(row.title + " " + row.description))) {
    return "outside_scope";
  }
  if (/\?|\b(?:declar(?:e|ation)|attest|certify|consent|salary expectations?|expected salary|availability|work authori[sz]ation|passport|government id|date of birth|marital status|screening questions?|answer the following|references required|portfolio required)\b/i.test(row.description)) {
    return "requires_answers";
  }
}

// A dedicated PostgreSQL session owns run consent. An API exit releases its
// lock, so an old queued application cannot restart delivery on a new boot.
export async function openConsent(pool: Pick<Pool, "connect">, id: string) {
  const client = await pool.connect();
  let lost = false;
  const onLoss = () => { lost = true; };
  client.once("error", onLoss);
  client.once("end", onLoss);
  try {
    const { rows: [binding] } = await client.query<{ pid: number; held: boolean }>(
      "select pg_backend_pid() as pid,pg_try_advisory_lock(17715,hashtext($1)) as held", [id]);
    if (!binding.held) throw new Error("Application run already active");
    return {
      pid: binding.pid, valid: () => !lost,
      async close() {
        try {
          if (!lost) await client.query("select pg_advisory_unlock(17715,hashtext($1))", [id]);
        } catch { lost = true; }
        finally {
          client.off("error", onLoss);
          client.off("end", onLoss);
          client.release(lost);
          lost = true;
        }
      },
    };
  } catch (error) {
    client.release(true);
    throw error;
  }
}
