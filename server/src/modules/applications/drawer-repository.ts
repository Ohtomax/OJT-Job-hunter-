import type { PoolClient } from "pg";
import { invalidTrackerCursor } from "./tracker-query.js";
import { readApplicationDraft, readApplicationRow, type Artifact } from "./review-repository.js";

export async function readApplicationDrawer(db: PoolClient, user: string, id: string) {
  const application = await readApplicationRow(db, user, id);
  const [details] = (await db.query<{
    current_draft_id: string | null; sources: unknown[]; sent: unknown; sync_status: string;
    last_sync_at: Date | null; prior_applications: unknown[]; analysis: unknown;
  }>(`select a.current_draft_id,
      (select f.assessment from app.job_ai_findings f where f.user_id=a.user_id
        and f.application_id=a.id and f.draft_id=a.current_draft_id) as analysis,
      (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'platform', l.platform, 'listing_url', l.listing_url,
        'method', l.application_method, 'title', l.title, 'company', l.company, 'description', l.description,
        'location', l.location, 'work_mode', l.work_mode, 'recruiter_email', l.recruiter_email, 'portal_url', l.portal_url,
        'subject_instruction', l.subject_template, 'letter_required', l.cover_letter_required, 'observed_at', l.last_seen_at)
        order by (l.id = a.selected_source_id) desc nulls last, l.platform, l.id), '[]'::jsonb)
        from app.listing_sources l where l.user_id = a.user_id and l.opportunity_id = a.opportunity_id) as sources,
      case when s.id is not null then jsonb_build_object('to', s.recipient, 'from', s.sender, 'subject', s.subject,
        'body', s.body_text, 'cover_letter', s.cover_letter_text, 'files', app.sent_file_refs(a.id), 'draft_id', s.draft_id,
        'cv_version_id', d.cv_version_id, 'gmail_message_id', s.gmail_message_id, 'gmail_thread_id', s.gmail_thread_id,
        'sent_at', s.accepted_at) end as sent, coalesce(s.sync_status, 'pending') as sync_status, s.last_sync_at,
      (select coalesce(jsonb_agg(jsonb_build_object('id', prior.id, 'company', role.company, 'role', role.title,
        'applied_at', prior.applied_at) order by prior.applied_at desc, prior.id), '[]'::jsonb)
        from app.applications prior join app.opportunities role on role.user_id = prior.user_id and role.id = prior.opportunity_id
        where o.requires_distinct_vacancy_review and prior.user_id = a.user_id and prior.id <> a.id
          and prior.applied_at is not null and exists (
            select from app.listing_sources revised join app.listing_sources previous
              on previous.user_id = revised.user_id and previous.adapter_id = revised.adapter_id
              and previous.external_key = revised.external_key
            where revised.user_id = a.user_id and revised.opportunity_id = a.opportunity_id
              and previous.opportunity_id = prior.opportunity_id
          )) as prior_applications
    from app.applications a join app.opportunities o on o.user_id = a.user_id and o.id = a.opportunity_id
    left join app.dispatches s on s.user_id = a.user_id and s.application_id = a.id and s.state = 'accepted'
    left join app.drafts d on d.user_id = s.user_id and d.id = s.draft_id
    where a.user_id = $1 and a.id = $2`, [user, id])).rows;
  const { current_draft_id, ...drawer } = details;
  const draft = current_draft_id ? await readApplicationDraft(db, user, id, current_draft_id) : null;
  const action_items = await readActionItems(db, user, id);
  return { application, ...drawer, draft, action_items };
}

export async function readActionItems(db: PoolClient, user: string, application: string, item?: string) {
  const { rows } = await db.query(`select i.id, i.version::double precision as version, i.kind, i.label as text,
      m.gmail_message_id as source_message_id, i.evidence_quote as source_quote, i.due_text, i.due_at, i.done
    from app.action_items i join app.thread_messages m on m.user_id = i.user_id and m.application_id = i.application_id
      and m.id = i.thread_message_id
    where i.user_id = $1 and i.application_id = $2 and ($3::uuid is null or i.id = $3)
    order by m.provider_time, m.gmail_message_id, i.id`, [user, application, item ?? null]);
  return rows;
}

export async function readDrawerMessages(db: PoolClient, user: string, id: string, anchor: string | null, limit: number) {
  if (anchor) {
    const exists = await db.query("select 1 from app.thread_messages where user_id = $1 and application_id = $2 and id = $3",
      [user, id, anchor]);
    if (!exists.rowCount) throw invalidTrackerCursor();
  }
  const { rows } = await db.query<{ id: string; payload: unknown }>(`select m.id, jsonb_build_object(
      'gmail_message_id', m.gmail_message_id, 'direction', m.direction, 'from', m.sender, 'to', m.recipients,
      'subject', m.subject, 'body', m.body_text, 'body_state', m.body_state, 'received_at', m.provider_time,
      'attachments', m.attachments) as payload
    from app.thread_messages m
    where m.user_id = $1 and m.application_id = $2 and ($3::uuid is null or (m.provider_time, m.gmail_message_id) > (
      select a.provider_time, a.gmail_message_id from app.thread_messages a
        where a.user_id = $1 and a.application_id = $2 and a.id = $3
    )) order by m.provider_time, m.gmail_message_id limit $4`, [user, id, anchor, limit + 1]);
  return rows;
}

export async function authorizeDrawerFile(db: PoolClient, application: string, file: string, actor: string | null) {
  const { rows } = await db.query<Artifact>("select * from app.authorize_drawer_file($1,$2,$3)", [application, file, actor]);
  return rows[0];
}
