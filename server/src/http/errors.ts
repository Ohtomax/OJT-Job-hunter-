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
  next();
};

export const handleHttpError: ErrorRequestHandler = (cause: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(cause);
    return;
  }

  const error = cause instanceof HttpError
    ? cause
    : new HttpError(500, "internal_error", "An unexpected error occurred.");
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
