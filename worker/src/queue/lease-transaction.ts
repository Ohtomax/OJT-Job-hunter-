import type { Pool, PoolClient } from "pg";

export interface JobLease {
  job_id: string;
  lease_token: string;
}

export function leaseTransaction(pool: Pick<Pool, "connect">, job: JobLease, isolation?: "repeatable read") {
  return async <Result>(operation: (db: PoolClient) => Promise<Result>): Promise<Result> => {
    const db = await pool.connect();
    let discard = false;
    try {
      await db.query(isolation ? "begin isolation level repeatable read" : "begin");
      await db.query("select set_config('app.job_id',$1,true),set_config('app.lease_token',$2,true)",
        [job.job_id, job.lease_token]);
      const result = await operation(db);
      await db.query("commit");
      return result;
    } catch (error) {
      try { await db.query("rollback"); } catch { discard = true; }
      throw error;
    } finally {
      db.release(discard);
    }
  };
}
