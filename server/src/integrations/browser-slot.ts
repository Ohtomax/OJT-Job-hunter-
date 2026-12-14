import type { Pool } from "pg";

// One session-level lock covers discovery and assisted review on this installation.
const acquire = "select pg_try_advisory_lock(17714, 18) as held";
const release = "select pg_advisory_unlock(17714, 18)";

export async function reserveBrowserSlot(pool: Pick<Pool, "connect">) {
  const db = await pool.connect();
  try {
    if (!(await db.query<{ held: boolean }>(acquire)).rows[0]?.held) {
      db.release();
      return null;
    }
  } catch (error) {
    db.release(true);
    throw error;
  }

  const lost = new AbortController();
  const onError = () => lost.abort();
  db.once("error", onError);
  db.once("end", onError);
  let disposed: Promise<void> | undefined;

  return {
    signal: lost.signal,
    close() {
      return disposed ??= (async () => {
        try {
          if (!lost.signal.aborted) await db.query(release);
        } catch {
          lost.abort();
        } finally {
          db.off("error", onError);
          db.off("end", onError);
          db.release(lost.signal.aborted);
        }
      })();
    },
  };
}
