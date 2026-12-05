import type { ApplicationMethod, Due, Outcome, Workflow } from "../../api/applications.ts";

export const outcomeLabel: Record<Outcome, string> = {
  prospect: "Prospect", applied: "Applied", replied: "Replied", interview_invite: "Interview invite", assessment: "Assessment",
  rejected: "Rejected", withdrawn: "Withdrawn",
};
export const workflowLabel: Record<Workflow, string> = {
  draft_pending: "Draft pending", needs_review: "Needs review", queued: "Queued", sending: "Sending",
  delivery_unknown: "Delivery unknown", sent: "Sent", portal_ready: "Portal ready", portal_submitted: "Portal submitted", closed: "Closed",
};
export const dueLabel: Record<Due, string> = { overdue: "Overdue", today: "Due today", upcoming: "Upcoming", none: "No deadline" };
export const methodLabel: Record<ApplicationMethod, string> = { direct_email: "Email", external_portal: "Portal" };
