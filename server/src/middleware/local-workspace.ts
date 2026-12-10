import type { RequestHandler } from "express";
import { HttpError } from "../http/errors.js";

export function admitLocalWorkspace(origin: string): RequestHandler {
  const host = new URL(origin).host;
  return (request, _response, next) => {
    const address = request.socket.remoteAddress;
    const loopback = address === "127.0.0.1" || address === "::ffff:127.0.0.1";
    const requestOrigin = request.get("Origin");
    const callback = request.method === "GET" && request.path === "/api/v1/gmail/callback";
    const site = request.get("Sec-Fetch-Site");
    if (!loopback || request.headers.host !== host || (requestOrigin !== undefined && requestOrigin !== origin)
      || (!callback && request.path.startsWith("/api/") && site && site !== "same-origin" && site !== "none")
      || (!["GET", "HEAD", "OPTIONS"].includes(request.method) && requestOrigin !== origin)) {
      throw new HttpError(403, "local_request_denied", "Open the workspace from its local address.");
    }
    next();
  };
}
