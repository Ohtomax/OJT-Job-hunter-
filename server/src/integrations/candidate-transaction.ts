import type { Pool, PoolClient } from "pg";
import type { CandidateIdentity } from "../middleware/candidate-auth.js";

export function createCandidateTransaction(pool: Pick<Pool, "connect">) {
  return async <Result>(
    identity: CandidateIdentity,
    operation: (client: PoolClient) => Promise<Result>,
    isolation?: "repeatable read",
  ): Promise<Result> => {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query(isolation ? "begin isolation level repeatable read" : "begin");
      await client.query("select set_config('app.user_id', $1, true)", [identity.userId]);
      const result = await operation(client);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  };
}
