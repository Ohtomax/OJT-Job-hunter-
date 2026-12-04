import type { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createConsentService } from "./consent-service.js";

const cookieName = "ojt_gmail_oauth";
const callbackPath = "/api/v1/gmail/callback";
const randomValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const callbackQuery = z.object({
  state: randomValue, code: z.string().min(1).max(4_096).optional(), error: z.string().min(1).max(128).optional(),
}).refine(input => (input.code === undefined) !== (input.error === undefined));
const emptyRequest = z.strictObject({});

export function mountGoogleConsent(options: {
  api: Router;
  candidate: Router;
  service: ReturnType<typeof createConsentService>;
  webOrigin: string;
  secureCookie: boolean;
}) {
  const cookieOptions = { path: callbackPath, httpOnly: true, sameSite: "lax", secure: options.secureCookie } as const;

  options.candidate.post("/gmail/connect", async (request, response) => {
    if (!emptyRequest.safeParse(request.body).success) {
      throw new HttpError(422, "invalid_request", "Send an empty JSON object to begin Google consent.");
    }
    const candidate = response.locals.candidate as CandidateIdentity;
    const result = await options.service.begin(candidate);
    response.cookie(cookieName, result.browser, { ...cookieOptions, expires: result.expires });
    response.status(200).json({ authorization_url: result.url, expires_at: result.expires.toISOString() });
  });

  options.api.get("/gmail/callback", async (request, response) => {
    const parsed = callbackQuery.safeParse(request.query);
    const matchingCookies = (request.get("Cookie") ?? "").split(";").map(cookie => cookie.trim())
      .filter(cookie => cookie.startsWith(`${cookieName}=`));
    const browser = randomValue.safeParse(matchingCookies[0]?.slice(cookieName.length + 1));
    if (!parsed.success || matchingCookies.length !== 1 || !browser.success) {
      throw new HttpError(400, "invalid_oauth_state", "This Google consent request has expired or is invalid.");
    }
    const result = await options.service.finish({ ...parsed.data, browser: browser.data });
    response.clearCookie(cookieName, cookieOptions);
    const destination = new URL("/settings/connections", options.webOrigin);
    destination.searchParams.set("gmail", result);
    response.redirect(303, destination.href);
  });
}
