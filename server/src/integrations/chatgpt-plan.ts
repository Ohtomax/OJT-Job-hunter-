import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { HttpError } from "../http/errors.js";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const usageScope = "chatgpt.tokens.use.direct";
const callbackPath = "/auth/callback";
const jwks = createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
const random = () => randomBytes(32).toString("base64url");
const unavailable = () => new HttpError(503, "chatgpt_unavailable", "ChatGPT is unavailable. Try again shortly or edit the letter yourself.");
const disconnected = () => new HttpError(409, "chatgpt_disconnected", "Connect your ChatGPT account to generate a draft.");
const invalidResult = () => new HttpError(502, "chatgpt_result_invalid", "ChatGPT did not return a usable suggestion. You can try again or edit the letter yourself.");

async function installationId(): Promise<string> {
  const directory = join(homedir(), ".ojt-job-hunter");
  const filename = join(directory, "chatgpt-host-id");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(filename, `urn:uuid:${randomUUID()}`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const value = (await readFile(filename, "utf8")).trim();
  if (!value.startsWith("urn:uuid:") || !z.uuid().safeParse(value.slice(9)).success) throw unavailable();
  return value;
}

async function verifyIdentity(token: string, clientId: string, nonce: string) {
  const { payload } = await jwtVerify(token, jwks, { issuer, audience: clientId, requiredClaims: ["exp", "nonce", "sub"] });
  if (payload.nonce !== nonce || !payload.sub) throw unavailable();
  return payload.sub;
}

const grant = z.object({
  access_token: z.string().min(1), id_token: z.string().min(1), scope: z.string(),
  expires_in: z.number().positive(), token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
});
const models = z.object({ models: z.array(z.object({ slug: z.string().min(1), visibility: z.string().optional() })) });

async function readOutput(response: Response) {
  if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw invalidResult();
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let output = "";
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw invalidResult();
      buffer += chunk.value;
      received += chunk.value.length;
      if (received > 512_000) throw invalidResult();
      let boundary = /\r?\n\r?\n/u.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/u).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) {
          let event;
          try { event = JSON.parse(data); } catch { throw invalidResult(); }
          if (!event || typeof event.type !== "string") throw invalidResult();
          if (event.type === "response.output_text.delta" && typeof event.delta === "string") output += event.delta;
          if (output.length > 12_000 || ["response.failed", "response.incomplete", "error"].includes(event.type)) throw invalidResult();
          if (event.type === "response.completed") return { text: output, items: event.response?.output as unknown };
        }
        boundary = /\r?\n\r?\n/u.exec(buffer);
      }
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export function createChatgptPlan({ request = fetch, hostId = installationId, identify = verifyIdentity } = {}) {
  type Pending = { cancel: () => void };
  type Session = { token: string; expiresAt: number; model?: string };
  const pending = new Map<string, Pending>();
  const sessions = new Map<string, Session>();
  const registrations = new Map<string, { clientId: string; subject?: string }>();
  const generating = new Set<string>();

  function sessionFor(owner: string) {
    const session = sessions.get(owner);
    if (session && session.expiresAt > Date.now() + 5_000) return session;
    sessions.delete(owner);
  }

  function disconnect(owner: string) {
    pending.get(owner)?.cancel();
    sessions.delete(owner);
    registrations.delete(owner);
  }

  async function connect(owner: string) {
    if (pending.has(owner)) throw new HttpError(409, "chatgpt_sign_in_pending", "Finish or cancel the current ChatGPT sign-in before starting another.");
    const state = random();
    const nonce = random();
    const verifier = random();
    const registration = registrations.get(owner);
    const controller = new AbortController();
    let callbackUri = "";
    let complete = false;
    const server = createServer(async (incoming, response) => {
      const reply = (status: number, message: string) => {
        response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
        response.end(message);
      };
      const url = new URL(incoming.url?.startsWith("/") ? `http://127.0.0.1${incoming.url}` : "http://127.0.0.1/");
      if (!callbackUri || incoming.method !== "GET" || incoming.headers.host !== new URL(callbackUri).host || url.pathname !== callbackPath) {
        reply(404, "ChatGPT sign-in callback not found.");
        return;
      }
      const received = Buffer.from(url.searchParams.get("state") ?? "");
      const expected = Buffer.from(state);
      if (complete || received.length !== expected.length || !timingSafeEqual(received, expected)) {
        reply(400, "This ChatGPT sign-in callback is invalid or expired.");
        return;
      }
      complete = true;
      try {
        const code = url.searchParams.get("code");
        const returnedClient = url.searchParams.get("client_id");
        const clientId = returnedClient ?? registration?.clientId;
        if (url.searchParams.has("error") || !code || !clientId || (registration && clientId !== registration.clientId)) throw unavailable();
        registrations.set(owner, { ...registration, clientId });
        const tokenResponse = await request(`${issuer}/api/accounts/oauth/token`, {
          method: "POST", redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier,
            redirect_uri: callbackUri, resource }),
        });
        if (!tokenResponse.ok) throw unavailable();
        const tokens = grant.parse(await tokenResponse.json());
        const subject = await identify(tokens.id_token, clientId, nonce);
        if (controller.signal.aborted || (registration?.subject && registration.subject !== subject)
          || !tokens.scope.split(/\s+/u).includes(usageScope)) throw unavailable();
        registrations.set(owner, { clientId, subject });
        sessions.set(owner, { token: tokens.access_token, expiresAt: Date.now() + tokens.expires_in * 1_000 });
        reply(200, "ChatGPT connected. Close this tab and return to the Approval queue.");
      } catch {
        reply(400, "ChatGPT sign-in was not completed. Return to the app to try again.");
      } finally { attempt.cancel(); }
    });
    const attempt: Pending = { cancel() {
      controller.abort();
      clearTimeout(timeout);
      if (pending.get(owner) === attempt) pending.delete(owner);
      server.close();
    } };
    const timeout = setTimeout(attempt.cancel, 180_000);
    timeout.unref();
    pending.set(owner, attempt);
    try {
      const host = await hostId();
      controller.signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
        server.listen({ host: "127.0.0.1", port: 0, signal: controller.signal }, () => resolve());
      });
      controller.signal.throwIfAborted();
      server.unref();
      const address = server.address();
      if (!address || typeof address === "string") throw unavailable();
      callbackUri = `http://127.0.0.1:${address.port}${callbackPath}`;
      const url = new URL(`${issuer}/api/accounts/authorize`);
      url.search = new URLSearchParams({ client_id: registration?.clientId ?? "dynamic_agent_client",
        ...(!registration && { agent_name_hint: "OJT Job Hunter" }), ext_agent_host_id: host, response_type: "code",
        redirect_uri: callbackUri, scope: `openid profile email offline_access resource.invoke ${usageScope}`, resource, state, nonce,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      }).toString();
      return url.toString();
    } catch {
      attempt.cancel();
      throw unavailable();
    }
  }

  async function respond(owner: string, instructions: string, input: unknown, web = false) {
    const session = sessionFor(owner);
    if (!session) throw disconnected();
    if (generating.has(owner)) throw new HttpError(409, "chatgpt_generation_pending", "Wait for the current ChatGPT suggestion to finish.");
    generating.add(owner);
    try {
      const headers = { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" };
      const signal = AbortSignal.timeout(45_000);
      async function checked(path: string, init: RequestInit = {}) {
        if (sessions.get(owner) !== session) throw disconnected();
        const response = await request(`${resource}${path}`, { ...init, headers, signal, redirect: "error" });
        if (response.status === 401) {
          if (sessions.get(owner) === session) sessions.delete(owner);
          throw disconnected();
        }
        if (response.status === 429) throw new HttpError(429, "chatgpt_usage_limit", "Your ChatGPT plan is temporarily rate or usage limited.");
        if (!response.ok) throw unavailable();
        return response;
      }
      if (!session.model) {
        const catalog = models.parse(await (await checked("/models")).json());
        session.model = catalog.models.find(model => model.visibility === "list")?.slug;
      }
      if (!session.model) throw unavailable();
      const response = await checked("/responses", { method: "POST", body: JSON.stringify({ model: session.model,
        store: false, stream: true, instructions, input: [{ role: "user", content: JSON.stringify(input) }],
        ...(web ? { tool_choice: "required", tools: [{ type: "web_search", filters: {
          allowed_domains: ["jobs.lever.co", "job-boards.greenhouse.io", "boards.greenhouse.io"],
        } }] } : {}),
      }) });
      return await readOutput(response);
    } catch (error) {
      throw error instanceof HttpError ? error : unavailable();
    } finally { generating.delete(owner); }
  }

  async function generate(owner: string, instructions: string, input: unknown) {
    return (await respond(owner, instructions, input)).text;
  }
  async function search(owner: string, instructions: string, input: unknown) {
    return respond(owner, instructions, input, true);
  }
  return { connect, disconnect, generate, search, connected: (owner: string) => !!sessionFor(owner),
    connecting: (owner: string) => pending.has(owner) };
}

export type ChatgptPlan = ReturnType<typeof createChatgptPlan>;
