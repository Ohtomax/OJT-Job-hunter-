import type { RequestHandler } from "express";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { HttpError } from "../http/errors.js";

const subjectSchema = z.uuid();
const authUserSchema = z.object({
  id: subjectSchema,
  email_confirmed_at: z.iso.datetime({ offset: true }),
  app_metadata: z.record(z.string(), z.unknown()),
});

export interface CandidateIdentity {
  readonly userId: string;
}

export type CandidateAuthenticator = (token: string) => Promise<CandidateIdentity>;

interface SupabaseAuthOptions {
  supabaseUrl: string;
  supabasePublishableKey: string;
  audience: "authenticated";
}

const unauthenticated = () => new HttpError(401, "authentication_required", "Sign in to continue.");
const authUnavailable = () => new HttpError(503, "auth_unavailable", "Sign-in verification is temporarily unavailable.");

export function createSupabaseAuthenticator(options: SupabaseAuthOptions): CandidateAuthenticator {
  const issuer = new URL("/auth/v1", options.supabaseUrl).href;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
    cacheMaxAge: 10 * 60_000,
    cooldownDuration: 1_000,
    timeoutDuration: 3_000,
  });

  return async (token) => {
    let subject: string;
    try {
      const { payload, protectedHeader } = await jwtVerify(token, jwks, {
        issuer,
        audience: options.audience,
        algorithms: ["ES256", "RS256"],
        requiredClaims: ["sub", "iat", "exp"],
      });
      const parsed = subjectSchema.safeParse(payload.sub);
      if (!parsed.success || !protectedHeader.kid || payload.role !== options.audience
        || (payload.iat ?? Infinity) > Date.now() / 1_000 + 5) {
        throw unauthenticated();
      }
      subject = parsed.data;
    } catch (error) {
      if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid
        || error instanceof errors.JOSEError && error.code === "ERR_JOSE_GENERIC"
        || error instanceof TypeError) {
        throw authUnavailable();
      }
      throw unauthenticated();
    }

    // Supabase's access token does not guarantee an email confirmation timestamp.
    let userResponse: Response;
    try {
      userResponse = await fetch(`${issuer}/user`, {
        headers: { Authorization: `Bearer ${token}`, apikey: options.supabasePublishableKey },
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
    } catch {
      throw authUnavailable();
    }

    if (userResponse.status === 401 || userResponse.status === 403 || userResponse.status === 404) {
      throw unauthenticated();
    }
    if (!userResponse.ok) throw authUnavailable();

    const raw: unknown = await userResponse.json().catch(() => null);
    const account = authUserSchema.safeParse(raw);
    if (!account.success || account.data.id !== subject
      || Object.hasOwn(account.data.app_metadata, "ojt_storage_role")) {
      throw unauthenticated();
    }
    return { userId: subject };
  };
}

export function requireCandidate(authenticate: CandidateAuthenticator): RequestHandler {
  return async (request, response, next) => {
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
      request.get("Authorization") ?? "",
    );
    if (!match?.[1]) throw unauthenticated();
    response.locals.candidate = await authenticate(match[1]);
    next();
  };
}
