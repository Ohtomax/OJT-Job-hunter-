import type { Pool } from "pg";
import { z } from "zod";
import type { ObservedMail } from "../adapters/gmail-thread.js";
import { exchangeLeasedMailbox, type MailboxAccess } from "../queue/leased-mailbox.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const evidence = z.object({ dispatch_id: z.uuid(), message_id: z.string(), rfc_message_id: z.string().nullable() });
const anchor = evidence.extend({ sender: z.email(), recipient: z.email(), subject: z.string(), body_text: z.string(), accepted_at: z.string(),
  attachments: z.array(z.object({ filename: z.string(), media_type: z.string(), size_bytes: z.int().nonnegative() })) });
const pollContext = z.object({ user_id: z.uuid(), mailbox_id: z.uuid(), mailbox_version: z.string().nullable(),
  mailbox_address: z.email().nullable(), thread_id: z.string(), anchors: z.array(anchor).min(1), observed: z.array(evidence) });
type PollContext = z.infer<typeof pollContext>;

type Observation = Omit<ObservedMail, "in_reply_to" | "references" | "is_sent" | "automated"> & {
  dispatch_id: string; direction: "outbound" | "inbound"; requires_extraction: boolean;
};

export function correlateThread(context: PollContext, providerMessages: ObservedMail[]): Observation[] {
  const observedIds = new Set(context.observed.map(item => item.message_id));
  const knownDispatches = new Map(context.anchors.map(item => [item.message_id, item.dispatch_id]));
  const byRfc = new Map<string, Set<string>>();
  function remember(id: string | null, dispatch: string) {
    if (!id) return;
    const owners = byRfc.get(id) ?? new Set<string>();
    owners.add(dispatch);
    byRfc.set(id, owners);
  }
  function owners(ids: string[]): Set<string> {
    return new Set(ids.flatMap(id => [...(byRfc.get(id) ?? [])]));
  }
  for (const row of [...context.anchors, ...context.observed]) remember(row.rfc_message_id, row.dispatch_id);
  const earliest = Math.min(...context.anchors.map(item => Date.parse(item.accepted_at))) - 120_000;
  const ownAddresses = new Set([context.mailbox_address, ...context.anchors.map(item => item.sender)].map(value => value?.toLowerCase()));
  const result: Observation[] = context.anchors.filter(item => !observedIds.has(item.message_id)).map(item => ({
    dispatch_id: item.dispatch_id, gmail_message_id: item.message_id, rfc_message_id: item.rfc_message_id,
    direction: "outbound", sender: item.sender, recipients: [item.recipient], subject: item.subject, body_text: item.body_text,
    provider_time: item.accepted_at, attachments: item.attachments, requires_extraction: false,
  }));

  for (const message of [...providerMessages].sort((a, b) => a.provider_time.localeCompare(b.provider_time)
    || a.gmail_message_id.localeCompare(b.gmail_message_id))) {
    const { is_sent, automated, in_reply_to, references, ...observation } = message;
    if (knownDispatches.has(message.gmail_message_id) || observedIds.has(message.gmail_message_id)) continue;
    const direct = owners(in_reply_to);
    const related = direct.size ? direct : owners(references);
    if (related.size > 1) continue;
    const [match] = related;
    const dispatch = match ?? (context.anchors.length === 1 && Date.parse(message.provider_time) >= earliest
      ? context.anchors[0].dispatch_id : undefined);
    if (!dispatch) continue;
    remember(message.rfc_message_id, dispatch);
    observedIds.add(message.gmail_message_id);
    const outbound = is_sent || ownAddresses.has(message.sender.toLowerCase());
    result.push({ ...observation, dispatch_id: dispatch, direction: outbound ? "outbound" : "inbound",
      requires_extraction: !outbound && !automated && Boolean(message.body_text?.trim()) && message.sender !== "(unknown sender)" });
  }
  return result;
}

export function createThreadPollWorker(pool: Pick<Pool, "connect" | "query">, options: {
  access?: MailboxAccess; syntheticReply?: boolean; read(access: string, threadId: string): Promise<ObservedMail[]>;
}) {
  return async function runOne() {
    const { rows } = await pool.query<JobLease>("select job_id,lease_token from app.claim_job('poll_thread',120)");
    const job = rows[0];
    if (!job) return false;
    const run = leaseTransaction(pool, job);
    const opened = await run(async db => (await db.query<{ context: unknown }>("select app.open_thread_poll() as context")).rows[0]?.context);
    if (!opened) {
      await run(db => db.query("select app.finish_job($1,$2,null,null)", [job.job_id, job.lease_token]));
      return true;
    }
    const parsed = pollContext.safeParse(opened);
    let observations: Observation[] | null = null;
    const context = parsed.success ? parsed.data : null;
    if (context?.mailbox_version && context.mailbox_address) {
      try {
        const token = options.access ? await exchangeLeasedMailbox(run, options.access, { userId: context.user_id,
          connectionId: context.mailbox_id, version: context.mailbox_version, address: context.mailbox_address }) : "fixture";
        const messages = await options.read(token, context.thread_id);
        const first = context.anchors[0];
        if (options.syntheticReply && context.mailbox_address === "candidate@workspace.test"
          && context.thread_id.startsWith("fixture-thread-") && first.rfc_message_id) {
          messages.push({
            gmail_message_id: `reply-${first.message_id}`, rfc_message_id: null, in_reply_to: [first.rfc_message_id],
            references: [], sender: first.recipient, recipients: [first.sender], subject: `Re: ${first.subject}`,
            body_text: "Thank you for your application. Please send your transcript of records.",
            provider_time: new Date(Date.parse(first.accepted_at) + 1).toISOString(),
            attachments: [], is_sent: false, automated: false,
          });
        }
        observations = correlateThread(context, messages);
      } catch { /* Preserve the last successful sync on provider or authorization failure. */ }
    }
    await run(db => db.query("select app.finish_thread_poll($1,$2::uuid[],$3::jsonb,$4)", [context?.mailbox_version ?? null,
      context?.anchors.map(item => item.dispatch_id) ?? null, JSON.stringify(observations ?? []), observations !== null]));
    return true;
  };
}
