import type { PoolClient } from "pg";
import type { CvUpload } from "./cv-upload-validator.js";

interface CvRow {
  id: string;
  filename: string;
  media_type: string;
  size_bytes: string;
  status: "uploaded" | "processing" | "ready" | "failed";
  failure_code: string | null;
  is_active: boolean;
  created_at: Date;
}

export async function findCvUpload(db: PoolClient, userId: string, id: string) {
  const { rows } = await db.query<CvRow & { request_digest: Buffer }>(
    `select c.id, c.original_filename as filename, c.media_type, c.byte_size as size_bytes,
        c.parse_state as status, c.failure_code, coalesce(c.id = p.active_cv_version_id, false) as is_active,
        c.created_at, app.cv_upload_digest(c.id) as request_digest
     from app.cv_versions c join app.profiles p on p.user_id = c.user_id
     where c.user_id = $1 and c.id = $2`, [userId, id],
  );
  const row = rows[0];
  if (!row) return null;
  const { request_digest: digest, ...cv } = row;
  return { digest, cv: { ...cv, size_bytes: Number(cv.size_bytes) } };
}

export async function reserveCvUpload(db: PoolClient, cv: CvUpload, attemptId: string, storageUser: string) {
  const { rows } = await db.query<{ key: string }>("select app.prepare_cv_upload($1, $2, $3, $4) as key",
    [cv.id, attemptId, storageUser, cv.extension],
  );
  if (!rows[0]?.key) throw new Error("CV upload reservation was not stored.");
  return rows[0].key;
}

export async function recordCvUpload(db: PoolClient, cv: CvUpload, attempt: string, fileHash: Buffer, requestHash: Buffer) {
  const { rows } = await db.query<{ created: boolean }>(
    "select app.finalize_cv_upload($1, $2, $3, $4, $5, $6, $7) as created",
    [cv.id, attempt, cv.filename, cv.contentType, cv.bytes.length, fileHash, requestHash],
  );
  return rows[0]?.created === true;
}

export async function authorizeCvUploadCleanup(db: PoolClient, attempt: string) {
  const { rows } = await db.query<{ key: string | null }>("select app.prepare_cv_upload_cleanup($1) as key", [attempt]);
  return rows[0]?.key ?? null;
}
