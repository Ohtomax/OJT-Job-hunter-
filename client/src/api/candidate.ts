import type { CandidateSession } from "../features/auth/session.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string[]>;

  constructor(status: number, code: string, message: string, fields: Record<string, string[]> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

type CandidateRequest = Omit<RequestInit, "body" | "headers" | "credentials" | "cache"> & {
  body?: unknown; retryAfterRefresh?: boolean;
};

export function createCandidateApi(base: string, owner?: string, auth?: CandidateSession) {
  let refreshing: ReturnType<CandidateSession["refresh"]> | undefined;
  const ended = () => new ApiError(401, "session_ended", "Your candidate session ended. Please sign in again.");
  async function request(path: string, options: CandidateRequest = {}) {
    const { body, retryAfterRefresh = !options.method || options.method === "GET", ...init } = options;
    const current = await auth?.getSession();
    if (auth && (!current || current.user.id !== owner)) throw ended();
    const multipart = body instanceof FormData;
    const send = (token?: string) => fetch(`${base.replace(/\/$/, "")}${path}`, {
      ...init, cache: "no-store", credentials: !auth ? "same-origin" : path === "/gmail/connect" ? "include" : "omit",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined && !multipart ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    });
    let response = await send(current?.access_token);
    if (auth && response.status === 401 && !init.signal?.aborted) {
      refreshing ??= auth.refresh().finally(() => { refreshing = undefined; });
      const refreshed = await refreshing;
      if (refreshed && refreshed.user.id === owner) {
        if (!retryAfterRefresh) throw new ApiError(401, "session_refreshed", "Your session was refreshed. Try the action again.");
        response = await send(refreshed.access_token);
      }
    }
    if (auth && response.status === 401) {
      if (!init.signal?.aborted && (await auth.getSession())?.user.id === owner) await auth.signOut().catch(() => {});
      throw ended();
    }
    if (!response.ok) {
      const result = await response.json().catch(() => null) as { error?: { code: string; message: string; fields?: Record<string, string[]> } } | null;
      const failure = result?.error;
      throw new ApiError(response.status, failure?.code ?? "request_failed", failure?.message ?? "The request could not be completed.", failure?.fields);
    }
    return response;
  }
  return {
    owner: owner ?? "local", request,
    async json<T>(path: string, options?: CandidateRequest): Promise<T> {
      const response = await request(path, options);
      return response.status === 204 ? undefined as T : await response.json() as T;
    },
  };
}

export type CandidateApi = ReturnType<typeof createCandidateApi>;
