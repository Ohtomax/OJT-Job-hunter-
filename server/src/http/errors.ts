import { randomUUID } from "node:crypto";
import type { ErrorRequestHandler, RequestHandler } from "express";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string[]>,
  ) {
    super(message);
  }
}

export const requestContext: RequestHandler = (_request, response, next) => {
  response.locals.requestId = randomUUID();
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  if (_request.secure) response.setHeader("Strict-Transport-Security", "max-age=31536000");
  next();
};

export const handleHttpError: ErrorRequestHandler = (cause: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(cause);
    return;
  }

  const parserType = cause && typeof cause === "object" && "type" in cause ? cause.type : null;
  const parserError = parserType === "entity.parse.failed"
    ? new HttpError(400, "invalid_json", "Use valid JSON in the request body.")
    : parserType === "entity.too.large"
      ? new HttpError(413, "body_too_large", "The request body exceeds the size limit.")
      : parserType === "charset.unsupported" || parserType === "encoding.unsupported"
        ? new HttpError(415, "unsupported_media_type", "Use a supported request encoding.")
        : null;
  const error = cause instanceof HttpError ? cause : parserError
    ?? new HttpError(500, "internal_error", "An unexpected error occurred.");
  if (error.status === 401) response.setHeader("WWW-Authenticate", "Bearer");
  response.status(error.status).json({
    error: {
      code: error.code,
      message: error.message,
      request_id: response.locals.requestId ?? randomUUID(),
      ...(error.fields && { fields: error.fields }),
    },
  });
};
