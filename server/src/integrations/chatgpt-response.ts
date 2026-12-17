import { HttpError } from "../http/errors.js";

type Failure = "timeout" | "network" | "interrupted" | "temporary" | "usage_unavailable"
  | "access_denied" | "request_rejected" | "model_unavailable" | "invalid_response" | "provider_error";

// Preserve the existing HTTP contract for other callers. Only the local lead
// controller uses the finer category. Never include provider text in an error.
export class InferenceError extends HttpError {
  constructor(readonly category: Failure) {
    const invalid = category === "invalid_response" || category === "interrupted";
    super(invalid ? 502 : 503, invalid ? "chatgpt_result_invalid" : "chatgpt_unavailable",
      invalid ? "ChatGPT did not return a usable suggestion." : "ChatGPT is unavailable. Try again shortly.");
  }

  get retryable() {
    return ["timeout", "network", "interrupted", "temporary", "usage_unavailable"].includes(this.category);
  }
}

export function inferenceSignal(mode?: "web" | "lead_analysis") {
  return AbortSignal.timeout(mode === "lead_analysis" ? 120_000 : 45_000);
}

export function requestError(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return new InferenceError("timeout");
  if (error instanceof HttpError) return error;
  if (error instanceof TypeError) return new InferenceError("network");
  return new InferenceError("provider_error");
}

export function providerError(status?: number, code?: unknown) {
  if (status === 429 || code === "subscription_sharing_usage_limit_exceeded" || code === "rate_limit_exceeded") {
    return new HttpError(429, "chatgpt_usage_limit", "Your ChatGPT plan is temporarily rate or usage limited.");
  }
  if (code === "subscription_sharing_usage_unavailable") return new InferenceError("usage_unavailable");
  if (status === 403 || code === "subscription_sharing_user_not_eligible") return new InferenceError("access_denied");
  if (status === 408) return new InferenceError("timeout");
  if ([500, 502, 503, 504].includes(status ?? 0) || code === "server_error"
      || code === "subscription_sharing_user_unavailable") return new InferenceError("temporary");
  if (status === 400 || status === 422 || code === "subscription_sharing_unsupported_capability"
      || code === "subscription_sharing_route_not_supported") return new InferenceError("request_rejected");
  return new InferenceError("provider_error");
}

export async function readOutput(response: Response) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new InferenceError("invalid_response");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let output = "";
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new InferenceError("interrupted");
      buffer += chunk.value;
      received += chunk.value.length;
      if (received > 512_000) throw new InferenceError("invalid_response");
      let boundary = /\r?\n\r?\n/u.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) {
          let event;
          try { event = JSON.parse(data); } catch { throw new InferenceError("invalid_response"); }
          if (!event || typeof event.type !== "string") throw new InferenceError("invalid_response");
          if (event.type === "response.output_text.delta" && typeof event.delta === "string") output += event.delta;
          if (event.type === "response.failed" || event.type === "error") {
            throw providerError(undefined, event.response?.error?.code ?? event.error?.code ?? event.code);
          }
          if (event.type === "response.incomplete" || output.length > 12_000) throw new InferenceError("invalid_response");
          if (event.type === "response.completed") return { text: output, items: event.response?.output as unknown };
        }
        boundary = /\r?\n\r?\n/u.exec(buffer);
      }
    }
  } finally { void reader.cancel().catch(() => {}); }
}
