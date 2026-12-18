import { HttpError } from "../http/errors.js";

type Failure = "timeout" | "network" | "interrupted" | "temporary" | "usage_unavailable"
  | "access_denied" | "request_rejected" | "model_unavailable" | "invalid_response" | "provider_error";

// Keep HTTP codes and lead retry categories stable. Only expose fixed messages.
const invalidMessages = {
  format: "ChatGPT returned an unexpected response format. Try again shortly.",
  stream: "ChatGPT returned an unsupported format instead of an event stream.",
  noBody: "ChatGPT returned an empty response. Try again shortly.",
  html: "The ChatGPT request returned an HTML page. Check your network connection.",
  json: "ChatGPT returned JSON without a valid completed response.",
  incomplete: "ChatGPT marked its response incomplete. Try a shorter request.",
  empty: "ChatGPT returned no text. Try rephrasing your request.",
  refusal: "ChatGPT declined the request. Review the wording before trying again.",
  limit: "The ChatGPT response exceeded the size limit. Try a shorter request.",
};

const runMessages = {
  timeout: "The ChatGPT request timed out. Try a new run when the connection is stable.",
  network: "The connection to ChatGPT failed. Check your network before starting a new run.",
  interrupted: "The ChatGPT response was interrupted. Check your connection and try again.",
  temporary: "ChatGPT is temporarily unavailable. Try again later.",
  usage_unavailable: "ChatGPT could not check your plan usage. Try again later.",
  access_denied: "ChatGPT denied access. Check the feature permissions for your account.",
  request_rejected: "ChatGPT rejected this request. Check whether your model supports the requested feature.",
  model_unavailable: "No available ChatGPT model was found. Check your account’s available models.",
  provider_error: "ChatGPT reported an error. Try again later.",
} satisfies Record<Exclude<Failure, "invalid_response">, string>;

export class InferenceError extends HttpError {
  readonly runMessage: string;

  constructor(readonly category: Failure, readonly detail: keyof typeof invalidMessages = "format") {
    const invalid = category === "invalid_response" || category === "interrupted";
    super(invalid ? 502 : 503, invalid ? "chatgpt_result_invalid" : "chatgpt_unavailable",
      category === "interrupted" ? runMessages.interrupted
        : invalid ? invalidMessages[detail] : "ChatGPT is unavailable. Try again shortly.");
    this.runMessage = category === "invalid_response" ? invalidMessages[detail] : runMessages[category];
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

const textLimit = 12_000;
const invalid = (detail: keyof typeof invalidMessages = "format") => new InferenceError("invalid_response", detail);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Prefer the completed assistant message over provisional deltas. Web tools and
// their citations stay intact for the independent search validator.
function completedOutput(response: unknown, deltas: string): { text: string; items: unknown } {
  if (response !== undefined && !record(response)) throw invalid();
  if (response?.error || response?.incomplete_details ||
      (response?.status !== undefined && response.status !== "completed")) throw invalid("incomplete");
  const items = response?.output;
  if (items !== undefined && !Array.isArray(items)) throw invalid();
  let text = "";
  let hasMessage = false, hasSearch = false;
  for (const item of items ?? []) {
    if (!record(item) || typeof item.type !== "string") throw invalid();
    if (item.type === "web_search_call") hasSearch = true;
    if (item.type !== "message") continue;
    if (item.role !== "assistant" || !Array.isArray(item.content)) throw invalid();
    if (item.status !== undefined && item.status !== "completed") throw invalid("incomplete");
    hasMessage = true;
    for (const part of item.content) {
      if (!record(part)) throw invalid();
      if (part.type === "refusal") throw invalid("refusal");
      if (part.type !== "output_text" || typeof part.text !== "string") throw invalid();
      text += part.text;
      if (text.length > textLimit) throw invalid("limit");
    }
  }
  if (items === undefined) text = deltas;
  if (!text.trim() && (hasMessage || !hasSearch)) throw invalid("empty");
  return { text, items };
}

function readJson(body: string) {
  let value: unknown;
  try { value = JSON.parse(body); } catch { throw invalid("json"); }
  if (!record(value)) throw invalid("json");
  if (value.type === "response.incomplete") throw invalid("incomplete");
  if (value.type === "response.failed" || value.type === "error" || value.error) {
    const error = record(value.response) ? value.response.error : value.error;
    throw providerError(undefined, record(error) ? error.code : value.code);
  }
  if (value.type !== undefined && value.type !== "response.completed") throw invalid("json");
  const result = value.type === "response.completed" ? value.response : value;
  if (!record(result)) throw invalid("json");
  if (result.status === "failed" || result.error) {
    throw providerError(undefined, record(result.error) ? result.error.code : result.code);
  }
  if (result.status === "incomplete") throw invalid("incomplete");
  if (result.status !== "completed" || !Array.isArray(result.output)
      || (result.object !== undefined && result.object !== "response")) throw invalid("json");
  return completedOutput(result, "");
}

export async function readOutput(response: Response) {
  const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.body) throw invalid("noBody");
  if (mime && !["text/event-stream", "application/json", "text/plain", "application/octet-stream"].includes(mime)) {
    void response.body.cancel().catch(() => {});
    throw invalid(mime === "text/html" ? "html" : "stream");
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let format: "json" | "events" | undefined;
  let needsEventHeader = mime !== "text/event-stream";
  let json = "";
  let pending = "";
  let lastWasCR = false;
  let data: string[] = [];
  let output = "";
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (!format) throw invalid("noBody");
        if (format === "json") return readJson(json);
        if (needsEventHeader) throw invalid("format");
        throw new InferenceError("interrupted");
      }
      received += chunk.value.length;
      if (received > 512_000) throw invalid("limit");
      // Some intermediaries label SSE as JSON or plain text. Never retry the
      // request or treat a partial event as a standalone response.
      if (!format) {
        const first = chunk.value.trimStart()[0];
        if (!first) continue;
        if (first === "<") throw invalid("html");
        format = first === "{" ? "json" : "events";
      }
      if (format === "json") {
        json += chunk.value;
        continue;
      }
      // A CR ends a line immediately. Swallow its optional LF even across chunks.
      const value = lastWasCR && chunk.value.startsWith("\n") ? chunk.value.slice(1) : chunk.value;
      lastWasCR = chunk.value.endsWith("\r");
      const lines = value.split(/\r\n|[\r\n]/u);
      lines[0] = pending + lines[0];
      pending = lines.pop()!;
      for (const line of lines) {
        if (needsEventHeader && line) {
          if (!/^(?:data|event|id|retry)?:/u.test(line)) throw invalid("format");
          needsEventHeader = false;
        }
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        if (line || !data.length) continue;
        const payload = data.join("\n");
        data = [];
        if (!payload) continue;
        if (payload === "[DONE]") throw new InferenceError("interrupted");
        let event;
        try { event = JSON.parse(payload); } catch { throw invalid(); }
        if (!event || typeof event.type !== "string") throw invalid();
        if (event.type === "response.failed" || event.type === "error") {
          throw providerError(undefined, event.response?.error?.code ?? event.error?.code ?? event.code);
        }
        if (event.type === "response.incomplete") throw invalid("incomplete");
        if (event.type === "response.refusal.done" || event.type === "response.refusal.delta") throw invalid("refusal");
        if (event.type === "response.output_text.delta") {
          if (typeof event.delta !== "string") throw invalid();
          output += event.delta;
          if (output.length > textLimit) throw invalid("limit");
        }
        if (event.type === "response.completed") return completedOutput(event.response, output);
      }
    }
  } finally { void reader.cancel().catch(() => {}); }
}
