import type { RequestHandler } from "express";
import { HttpError } from "../http/errors.js";
import type { RateStore } from "../integrations/redis-rate-store.js";
import type { CandidateIdentity } from "./candidate-auth.js";

const minute = 60_000;
const methods = new Set(["GET", "POST", "PATCH", "DELETE"]);
const allowedHeaders = new Set(["authorization", "content-type"]);

export function allowBrowserOrigin(webOrigin: string): RequestHandler {
  return (request, response, next) => {
    response.vary("Origin");
    const origin = request.get("Origin");
    if (!origin) {
      next();
      return;
    }
    if (origin !== webOrigin) throw new HttpError(403, "origin_denied", "This origin is not allowed.");

    response.setHeader("Access-Control-Allow-Origin", webOrigin);
    response.setHeader("Access-Control-Expose-Headers", "Retry-After, Content-Disposition");
    if (request.path === "/gmail/connect") response.setHeader("Access-Control-Allow-Credentials", "true");

    if (request.method !== "OPTIONS") {
      next();
      return;
    }
    response.vary("Access-Control-Request-Method");
    response.vary("Access-Control-Request-Headers");
    const requestedMethod = request.get("Access-Control-Request-Method") ?? "";
    const headers = request.get("Access-Control-Request-Headers")?.split(",") ?? [];
    if (!methods.has(requestedMethod) || headers.some(header => !allowedHeaders.has(header.trim().toLowerCase()))) {
      throw new HttpError(403, "preflight_denied", "This browser request is not allowed.");
    }
    response.setHeader("Access-Control-Allow-Methods", [...methods].join(", "));
    response.setHeader("Access-Control-Allow-Headers", [...allowedHeaders].join(", "));
    response.sendStatus(204);
  };
}

function readSpecialLimit(method: string, path: string, uploadsPerHour: number) {
  if (method === "POST" && (path === "/cvs" || path === "/documents")) return ["upload", uploadsPerHour, 60 * minute] as const;
  if (method === "GET" && path === "/exports/applications") return ["export", 10, 15 * minute] as const;
  if (method === "POST" && path === "/gmail/connect") return ["gmail_connect", 10, 15 * minute] as const;
}

export function createRequestLimits(store: RateStore, uploadsPerHour = 10) {
  const ip: RequestHandler = async (request, response, next) => {
    const address = request.ip ?? request.socket.remoteAddress ?? "unknown";
    const callback = request.method === "GET" && request.path === "/gmail/callback";
    const retry = await limit(callback ? "gmail_callback" : "ip", address, callback ? 60 : 600,
      callback ? 15 * minute : minute);
    if (retry > 0) {
      response.setHeader("Retry-After", String(retry));
      throw new HttpError(429, "rate_limited", "Too many requests. Try again later.");
    }
    next();
  };

  const candidate: RequestHandler = async (request, response, next) => {
    const identity = response.locals.candidate as CandidateIdentity;
    let retry = await limit("candidate", identity.userId, 240, minute);
    const special = readSpecialLimit(request.method, request.path.replace(/\/$/, ""), uploadsPerHour);
    if (retry === 0 && special) retry = await limit(special[0], identity.userId, special[1], special[2]);
    if (retry > 0) {
      response.setHeader("Retry-After", String(retry));
      throw new HttpError(429, "rate_limited", "Too many requests. Try again later.");
    }
    next();
  };

  async function limit(scope: string, subject: string, max: number, windowMs: number): Promise<number> {
    try {
      return await store.retryAfter(scope, subject, max, windowMs);
    } catch {
      throw new HttpError(503, "admission_unavailable", "Request verification is temporarily unavailable.");
    }
  }

  return { ip, candidate };
}
