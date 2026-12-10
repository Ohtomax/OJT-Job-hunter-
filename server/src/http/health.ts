import type { Express } from "express";
import type { Pool, QueryConfig } from "pg";

export function mountHealthProbes(app: Express, pool: Pick<Pool, "query">, ready?: () => Promise<unknown>): void {
  app.get("/health/live", (_request, response) => {
    response.status(200).json({ status: "ok" });
  });

  app.get("/health/ready", async (_request, response) => {
    const query: QueryConfig & { query_timeout: number } = { text: "select 1", query_timeout: 1_000 };
    try {
      await Promise.all([pool.query(query), ready?.()]);
      response.status(200).json({ status: "ready" });
    } catch {
      response.status(503).json({ status: "unavailable" });
    }
  });
}
