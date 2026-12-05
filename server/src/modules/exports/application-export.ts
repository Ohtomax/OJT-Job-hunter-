import type { PoolClient } from "pg";
import writeExcelFile, { type SheetData } from "write-excel-file/node";
import { trackerSelection } from "../applications/tracker-repository.js";
import type { GridQuery } from "../applications/tracker-query.js";

export const exportLimit = 10_000;

type ExportRow = {
  id: string; company: string; role: string; platforms: string[]; method: string | null; rule_id: string;
  match_score: number; workflow_state: string; status: string; found_at: Date; applied_at: Date | null;
  follow_up_due_at: Date | null; due: string; source_url: string | null;
};

const headers = ["Application ID", "Company", "Role", "Platforms", "Method", "Winning rule ID", "Match score", "Workflow",
  "Outcome", "Date found (UTC)", "Date applied (UTC)", "Follow-up due (UTC)", "Due indicator", "Source URL"];

export async function readExportRows(db: PoolClient, owner: string, filter: GridQuery): Promise<ExportRow[]> {
  const { from, where, orderBy, bind, parameters } = trackerSelection(owner, filter);
  // One statement uses the same snapshot for selection, ordering, overflow and exported values.
  const { rows } = await db.query<ExportRow>(`select r.id, r.company, r.role, r.platforms, r.method, r.rule_id, r.match_score,
      r.workflow_state, r.status, r.found_at, r.applied_at, r.follow_up_due_at, r.due, r.source_url
    ${from}
    where ${where} ${orderBy} limit ${bind(exportLimit + 1)}`, parameters);
  return rows;
}

function values(row: ExportRow) {
  return [row.id, row.company, row.role, row.platforms.join(", "), row.method, row.rule_id, row.match_score, row.workflow_state,
    row.status, row.found_at, row.applied_at, row.follow_up_due_at, row.due, row.source_url];
}

function csvField(value: string | number | Date | null) {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const text = value instanceof Date ? value.toISOString() : value;
  const formulaPrefix = /^(?:[\p{White_Space}\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]|[\t\n\r\0])/u;
  const literal = formulaPrefix.test(text) ? `'${text}` : text;
  return `"${literal.replaceAll('"', '""')}"`;
}

export function encodeApplicationCsv(rows: ExportRow[]): Buffer {
  const lines = [headers.map(csvField).join(","), ...rows.map(row => values(row).map(csvField).join(","))];
  return Buffer.from(`\uFEFF${lines.join("\r\n")}\r\n`, "utf8");
}

export function encodeApplicationXlsx(rows: ExportRow[]): Promise<Buffer> {
  const data: SheetData = [headers.map(value => ({ value, fontWeight: "bold", backgroundColor: "#E9EFF4" }))];
  for (const row of rows) data.push(values(row).map(value => {
    if (value instanceof Date) return { value, type: Date, format: "yyyy-mm-dd hh:mm:ss" };
    if (typeof value === "string") return { value, type: String };
    return value;
  }));
  return writeExcelFile(data, {
    sheet: "Applications", stickyRowsCount: 1,
    columns: [38, 26, 30, 20, 18, 38, 12, 22, 20, 24, 24, 26, 16, 45].map(width => ({ width })),
  }).toBuffer();
}
