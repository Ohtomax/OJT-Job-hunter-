import type { PoolClient } from "pg";

export interface CvView {
  id: string;
  filename: string;
  media_type: string;
  size_bytes: string;
  status: string;
  failure_code: string | null;
  is_active: boolean;
  created_at: Date;
}

const projection = `c.id, c.original_filename as filename, c.media_type, c.byte_size as size_bytes,
    c.parse_state as status, c.failure_code, coalesce(c.id = p.active_cv_version_id, false) as is_active, c.created_at`;

export function toCvResponse<Row extends CvView>(row: Row) {
  return { ...row, size_bytes: Number(row.size_bytes) };
}

export async function hasCvVersion(db: PoolClient, candidateId: string, id: string) {
  return (await db.query("select id from app.cv_versions where user_id=$1 and id=$2", [candidateId, id])).rowCount === 1;
}

export async function listCvVersions(db: PoolClient, candidateId: string, anchor: string | null, take: number) {
  const { rows } = await db.query<CvView>(
    `select ${projection} from app.cv_versions c join app.profiles p on p.user_id=c.user_id
     where c.user_id=$1 and ($2::uuid is null or (c.created_at,c.id) < (
         select a.created_at,a.id from app.cv_versions a where a.user_id=$1 and a.id=$2
     )) order by c.created_at desc,c.id desc limit $3`, [candidateId, anchor, take],
  );
  return rows;
}

export async function readCvVersion(db: PoolClient, candidateId: string, id: string) {
  const { rows } = await db.query<CvView & { extraction: unknown }>(
    `select ${projection}, case when c.parse_state='ready' then c.structured_cv end as extraction
     from app.cv_versions c join app.profiles p on p.user_id=c.user_id
     where c.user_id=$1 and c.id=$2`, [candidateId, id],
  );
  return rows[0];
}

export async function activateCvVersion(db: PoolClient, id: string, version: number) {
  const { rows } = await db.query<{ result: string }>("select app.activate_cv($1,$2) as result", [id, version]);
  return rows[0]?.result;
}
