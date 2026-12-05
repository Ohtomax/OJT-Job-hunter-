import type { PoolClient } from "pg";
import { invalidTrackerCursor, type GridQuery } from "./tracker-query.js";

const sorts = {
  company: { field: "lower(r.company)", type: "text" }, role: { field: "lower(r.role)", type: "text" },
  match_score: { field: "r.match_score", type: "smallint" }, applied_at: { field: "r.applied_at", type: "timestamptz" },
  follow_up_due_at: { field: "r.follow_up_due_at", type: "timestamptz" }, created_at: { field: "r.created_at", type: "timestamptz" },
};

export function trackerSelection(owner: string, query: GridQuery) {
  const parameters: (string | number)[] = [owner];
  const bind = (value: string | number) => `$${parameters.push(value)}`;
  const clauses = ["r.user_id=$1"];
  if (query.q) {
    const term = bind(`%${query.q.replace(/[\\%_]/g, "\\$&")}%`);
    clauses.push(`(lower(r.company) like ${term} or lower(r.role) like ${term})`);
  }
  if (query.platform) clauses.push(`${bind(query.platform)}=any(r.platforms)`);
  if (query.workflow_state) clauses.push(`r.workflow_state=${bind(query.workflow_state)}`);
  if (query.status) clauses.push(`r.status=${bind(query.status)}`);
  if (query.method) clauses.push(`r.method=${bind(query.method)}`);
  if (query.min_score !== undefined) clauses.push(`r.match_score>=${bind(query.min_score)}`);
  if (query.max_score !== undefined) clauses.push(`r.match_score<=${bind(query.max_score)}`);
  if (query.due) clauses.push(`r.due=${bind(query.due)}`);
  if (query.applied_from) clauses.push(`r.applied_at>=(${bind(query.applied_from)}::date::timestamp at time zone r.time_zone)`);
  if (query.applied_to) clauses.push(`r.applied_at<((${bind(query.applied_to)}::date+1)::timestamp at time zone r.time_zone)`);
  const { field, type } = sorts[query.sort];
  const order = query.direction === "asc" ? "asc" : "desc";
  return {
    from: "from app.application_rows r",
    where: clauses.join(" and "), sortField: field, sortType: type, parameters, bind,
    orderBy: `order by ${field} ${order} nulls last,r.id ${order}`, comparison: order === "asc" ? ">" : "<",
  };
}

export async function readTrackerPage(db: PoolClient, owner: string, filter: GridQuery, anchorId: string | null, limit: number) {
  const query = trackerSelection(owner, filter);
  const { from, where, orderBy, bind, parameters, sortField, sortType, comparison } = query;
  let seek = "";
  if (anchorId) {
    const anchor = bind(anchorId);
    const { rows } = await db.query<{ key: string | null }>(
      `select ${sortField}::text as key ${from} where ${where} and r.id=${anchor}`, parameters,
    );
    if (!rows[0]) throw invalidTrackerCursor();
    const tie = `r.id${comparison}${anchor}::uuid`;
    if (rows[0].key === null) seek = ` and (${sortField} is null and ${tie})`;
    else {
      const key = `${bind(rows[0].key)}::${sortType}`;
      seek = ` and (${sortField} is null or ${sortField}${comparison}${key} or (${sortField}=${key} and ${tie}))`;
    }
  }
  const count = bind(limit + 1);
  return (await db.query<{ id: string; payload: unknown }>(
    `select r.id, ${publicApplicationRow} as payload ${from} where ${where}${seek} ${orderBy} limit ${count}`, parameters,
  )).rows;
}

export const publicApplicationRow = "to_jsonb(r)-array['user_id','found_at','source_url','time_zone']";
