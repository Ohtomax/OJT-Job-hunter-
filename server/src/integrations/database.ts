import { readFileSync } from "node:fs";
import pg from "pg";

export function createDatabasePool(connectionUrl: string, caFile: string): pg.Pool {
  const url = new URL(connectionUrl);
  return new pg.Pool({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: { ca: readFileSync(caFile), rejectUnauthorized: true },
    max: 5,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
  });
}
