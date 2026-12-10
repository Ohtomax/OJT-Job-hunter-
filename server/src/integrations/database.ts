import { readFileSync } from "node:fs";
import pg from "pg";

export function createDatabasePool(connectionUrl: string, caFile: string | null): pg.Pool {
  const url = new URL(connectionUrl);
  if (!caFile && (url.hostname !== "127.0.0.1" || url.searchParams.has("sslmode"))) {
    throw new Error("Local database connections must use IPv4 loopback.");
  }
  return new pg.Pool({
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: caFile ? { ca: readFileSync(caFile), rejectUnauthorized: true } : false,
    max: 5,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
  });
}
