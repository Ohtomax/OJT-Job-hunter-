import { z } from "zod";
import { invalidHeader } from "@ojt-job-hunter/domain";
import { HttpError } from "../../http/errors.js";

const version = z.int().positive();
const content = (maximum: number) => z.string().max(maximum).refine(value => !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value));
const patch = z.strictObject({
  expected_version: version,
  selected_source_id: z.uuid().optional(),
  subject: z.string().min(1).max(200).refine(value => !!value.trim() && !invalidHeader.test(value)).optional(),
  body: content(20_000).optional(),
  cover_letter: content(20_000).nullable().optional(),
  answers: z.array(z.strictObject({ question: z.string().min(1).max(1_000), answer: content(4_000).nullable() })).max(50).optional(),
  documents: z.array(z.strictObject({ document_id: z.uuid(), requirement_id: z.string().min(1).max(100).nullable() })).max(10).optional(),
}).refine(input => Object.keys(input).length > 1, { message: "Specify at least one editable field." });
const approval = z.strictObject({ expected_version: version, draft_id: z.uuid(), confirm_distinct_vacancy: z.boolean().optional() });
const versionCommand = z.strictObject({ expected_version: version });
const statusCommand = z.strictObject({
  expected_version: version,
  status_override: z.enum(["applied", "replied", "interview_invite", "assessment", "rejected", "withdrawn"]).nullable(),
});
const itemCommand = z.strictObject({ expected_version: version, done: z.boolean() });

export type DraftPatch = z.infer<typeof patch>;
export type Approval = z.infer<typeof approval>;

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const fields: Record<string, string[]> = {};
  for (const issue of result.error.issues) {
    const name = issue.path.join(".") || "body";
    (fields[name] ??= []).push("Check this value and its permitted format.");
  }
  throw new HttpError(422, "invalid_application_command", "Check the application command fields.", fields);
}

export const parseDraftPatch = (data: unknown) => parse(patch, data);
export const parseApproval = (data: unknown) => parse(approval, data);
export const parseVersionCommand = (data: unknown) => parse(versionCommand, data);
export const parseStatusCommand = (data: unknown) => parse(statusCommand, data);
export const parseItemCommand = (data: unknown) => parse(itemCommand, data);
