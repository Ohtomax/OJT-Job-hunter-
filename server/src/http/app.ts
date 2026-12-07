import express, { Router } from "express";
import type { Pool } from "pg";
import { createCandidateTransaction } from "../integrations/candidate-transaction.js";
import { requireCandidate, type CandidateAuthenticator } from "../middleware/candidate-auth.js";
import type { RateStore } from "../integrations/redis-rate-store.js";
import { allowBrowserOrigin, createRequestLimits } from "../middleware/request-admission.js";
import { createProfileRouter } from "../modules/profile/profile-router.js";
import { createProfileService } from "../modules/profile/profile-service.js";
import { mountGoogleConsent } from "../modules/gmail/consent-router.js";
import type { createConsentService } from "../modules/gmail/consent-service.js";
import { createConnectionService, type GmailRevocation } from "../modules/gmail/connection-service.js";
import { mountGmailConnection } from "../modules/gmail/connection-router.js";
import type { CandidateStorage } from "../integrations/candidate-storage.js";
import { mountCvUpload } from "../modules/cv/cv-upload-router.js";
import { createCvUploadService } from "../modules/cv/cv-upload-service.js";
import { mountCvVersions } from "../modules/cv/cv-versions-router.js";
import { mountDocuments } from "../modules/documents/document-router.js";
import { mountRules } from "../modules/rules/rule-router.js";
import { mountApplicationReview } from "../modules/applications/review-router.js";
import { mountApplicationDrawer } from "../modules/applications/drawer-router.js";
import { mountTracker } from "../modules/applications/tracker-router.js";
import { mountApplicationExport } from "../modules/exports/export-router.js";
import { handleHttpError, HttpError, requestContext } from "./errors.js";
import { mountHealthProbes } from "./health.js";
import type { ChatgptPlan } from "../integrations/chatgpt-plan.js";
import { mountChatgptDraft } from "../modules/applications/chatgpt-router.js";

export function createApp({ pool, authenticate, rateStore, webOrigin, trustedProxies, googleConsent, gmailRevocation, cvStorage, chatgptPlan }: {
  pool: Pick<Pool, "connect" | "query">;
  authenticate: CandidateAuthenticator;
  rateStore: RateStore;
  webOrigin: string;
  trustedProxies?: string[];
  googleConsent?: { service: ReturnType<typeof createConsentService>; secureCookie: boolean };
  gmailRevocation?: GmailRevocation;
  cvStorage?: CandidateStorage;
  chatgptPlan?: ChatgptPlan;
}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("case sensitive routing", true);
  app.set("strict routing", true);
  if (trustedProxies?.length) app.set("trust proxy", trustedProxies);
  app.use(requestContext);
  mountHealthProbes(app, pool);

  const api = Router({ caseSensitive: true, strict: true });
  const limits = createRequestLimits(rateStore);
  api.use(allowBrowserOrigin(webOrigin), limits.ip);
  const candidate = Router({ caseSensitive: true, strict: true });
  candidate.use(requireCandidate(authenticate), limits.candidate);
  candidate.use((request, _response, next) => {
    const hasBody = Boolean(request.get("Transfer-Encoding")) || Number(request.get("Content-Length")) > 0;
    const privateUpload = request.method === "POST" && ["/cvs", "/documents"].includes(request.path.replace(/\/$/, ""));
    if (hasBody && !privateUpload && !request.is("application/json")) {
      throw new HttpError(415, "unsupported_media_type", "Send the request body as application/json.");
    }
    next();
  });
  candidate.use(express.json({ limit: "512kb" }));
  if (googleConsent) mountGoogleConsent({ api, candidate, webOrigin, ...googleConsent });
  mountGmailConnection(candidate, createConnectionService(pool, gmailRevocation));
  mountCvUpload(candidate, cvStorage && createCvUploadService(pool, cvStorage));
  mountCvVersions(candidate, pool);
  mountDocuments(candidate, pool, cvStorage);
  mountRules(candidate, pool);
  mountApplicationReview(candidate, pool, cvStorage);
  mountChatgptDraft(candidate, pool, chatgptPlan);
  mountApplicationDrawer(candidate, pool, cvStorage);
  mountTracker(candidate, pool);
  mountApplicationExport(candidate, pool);
  candidate.use("/profile", createProfileRouter(createProfileService(createCandidateTransaction(pool))));
  api.use(candidate);
  app.use("/api/v1", api);
  app.use((_request, _response, next) => next(new HttpError(404, "not_found", "The requested resource was not found.")));
  app.use(handleHttpError);
  return app;
}
