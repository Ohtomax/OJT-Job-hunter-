import type { PoolClient } from "pg";
import type { DocumentList } from "./document-input.js";

interface DocumentRow {
  id: string;
  application_id: string | null;
  category: string;
  purpose: string;
  filename: string;
  media_type: string;
  size_bytes: string;
  sha256: string;
  status: "uploaded" | "checking" | "ready" | "failed";
  failure_code: string | null;
  created_at: Date;
}

const projection = `d.id, d.application_id, d.category, d.purpose, d.original_filename as filename, d.media_type,
    d.byte_size as size_bytes, encode(d.sha256, 'hex') as sha256, d.status, d.failure_code, d.created_at`;

export function documentResponse(row: DocumentRow) {
  return { ...row, size_bytes: Number(row.size_bytes) };
}

export async function findDocument(db: PoolClient, owner: string, id: string) {
  const { rows } = await db.query<DocumentRow>(
    `select ${projection} from app.documents d where d.user_id = $1 and d.id = $2`, [owner, id],
  );
  return rows[0];
}

export async function ownsDocumentApplication(db: PoolClient, owner: string, application: string) {
  const { rowCount } = await db.query("select id from app.applications where user_id = $1 and id = $2", [owner, application]);
  return rowCount === 1;
}

export async function listDocuments(db: PoolClient, owner: string, filters: Omit<DocumentList, "cursor" | "limit">,
  anchor: string | null, limit: number) {
  const { rows } = await db.query<DocumentRow>(`select ${projection} from app.documents d
    where d.user_id = $1 and ($2::text is null or d.category = $2) and ($3::text is null or d.purpose = $3)
      and ($4::uuid is null or d.application_id is null or d.application_id = $4)
      and ($5::text is null or d.status = $5)
      and ($6::uuid is null or (d.created_at, d.id) < (
        select a.created_at, a.id from app.documents a where a.user_id = $1 and a.id = $6
      ))
    order by d.created_at desc, d.id desc limit $7`,
  [owner, filters.category, filters.purpose, filters.application_id, filters.status, anchor, limit]);
  return rows;
}
