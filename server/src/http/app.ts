import { join } from "node:path";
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
import { mountGmailConnection, type LocalGmailMode } from "../modules/gmail/connection-router.js";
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
import { admitLocalWorkspace } from "../middleware/local-workspace.js";
import { mountHealthProbes } from "./health.js";
import type { ChatgptPlan } from "../integrations/chatgpt-plan.js";
import { mountChatgptDraft } from "../modules/applications/chatgpt-router.js";
import { mountDiscovery } from "../modules/discovery/discovery-router.js";
import { createLeadAnalysis, mountLeadAnalysis } from "../modules/leads/lead-ai-router.js";
import { mountLeads } from "../modules/leads/lead-router.js";
import { mountDashboard } from "../modules/dashboard/dashboard-router.js";
import { createSearchSession } from "../modules/job-ai/search-session.js";
import { searchOptions } from "../modules/job-ai/options.js";
import { liveLicenses } from "../modules/job-ai/web-search.js";
import { createJobHandler } from "../modules/job-ai/job-handler.js";
import { mountSelectedPosting } from "../modules/job-ai/selected-posting.js";
import { mountJobAi } from "../modules/job-ai/job-ai-router.js";
import { createDiscoveryAgent, mountDiscoveryAgent } from "../modules/job-ai/discovery-agent.js";
import { discoveryStore } from "../modules/job-ai/discovery-store.js";
import { mountStudy } from "../modules/study/router.js";
import { createOvernightAgent, mountOvernightAgent } from "../modules/overnight/agent.js";
import { createPortalAssist, mountPortalAssist } from "../modules/applications/portal-assist.js";

export function createApp({ pool, authenticate, rateStore, webOrigin, trustedProxies, googleConsent, gmailRevocation, cvStorage, chatgptPlan, local }: {
  pool: Pick<Pool, "connect" | "query">;
  authenticate?: CandidateAuthenticator;
  local?: { workspaceId: string; frontend: string; ready: () => Promise<unknown>; gmailMode: LocalGmailMode;
    discoveryRestoreHold?: boolean; mailAlerts?: boolean; licensedFeeds?: { id: string; until?: string }[];
    portalAssist?: ReturnType<typeof createPortalAssist>; overnightBackground?: boolean };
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
  if (!local && !authenticate) throw new Error("An authentication mode is required.");
  if (!local && trustedProxies?.length) app.set("trust proxy", trustedProxies);
  app.use(requestContext);
  if (local) app.use(admitLocalWorkspace(webOrigin));
  mountHealthProbes(app, pool, local?.ready);

  const api = Router({ caseSensitive: true, strict: true });
  const limits = createRequestLimits(rateStore, local ? 30 : undefined);
  api.use(allowBrowserOrigin(webOrigin), limits.ip);
  const candidate = Router({ caseSensitive: true, strict: true });
  candidate.use(local ? (_request, response, next) => {
    response.locals.candidate = { userId: local.workspaceId };
    next();
  } : requireCandidate(authenticate!), limits.candidate);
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
  mountGmailConnection(candidate, createConnectionService(pool, gmailRevocation), local?.gmailMode);
  mountCvUpload(candidate, cvStorage && createCvUploadService(pool, cvStorage));
  mountCvVersions(candidate, pool);
  mountDocuments(candidate, pool, cvStorage);
  mountRules(candidate, pool);
  mountApplicationReview(candidate, pool, cvStorage);
  const agent = local && createDiscoveryAgent(local.workspaceId, chatgptPlan,
    discoveryStore(pool,local.workspaceId,!!local.mailAlerts), !!local.discoveryRestoreHold);
  const overnight = local && createOvernightAgent(pool,local.workspaceId,chatgptPlan,!!local.discoveryRestoreHold,!!local.mailAlerts);
  if (local) {
    mountStudy(candidate, pool, chatgptPlan);
    if (overnight) {
      mountOvernightAgent(candidate,overnight);
      if (local.overnightBackground) overnight.schedule();
      app.once("overnight:shutdown",overnight.stop);
    }
    mountLeadAnalysis(candidate, createLeadAnalysis(pool, local.workspaceId, chatgptPlan, local.discoveryRestoreHold));
    const transaction = createCandidateTransaction(pool);
    const jobs = createSearchSession(local.workspaceId, chatgptPlan, ids => transaction({ userId: local.workspaceId },
      async db => ({ ...await searchOptions(db, local.gmailMode === "live", !!local.mailAlerts && !local.discoveryRestoreHold, ids),
        licensed: liveLicenses(local.licensedFeeds ?? []).length > 0 })), local.discoveryRestoreHold);
    if (!local.discoveryRestoreHold) mountSelectedPosting(candidate, pool, chatgptPlan);
    if (agent) mountDiscoveryAgent(candidate, agent, jobs);
    mountJobAi(candidate, jobs, createJobHandler(pool, local.workspaceId, chatgptPlan, local.licensedFeeds ?? [], cvStorage));
  }
  mountChatgptDraft(candidate, pool, chatgptPlan);
  mountApplicationDrawer(candidate, pool, cvStorage, !!local && !local.discoveryRestoreHold);
  mountTracker(candidate, pool);
  mountApplicationExport(candidate, pool);
  if (local) {
    const portal = local.portalAssist ?? createPortalAssist(pool, { restoreHold: local.discoveryRestoreHold });
    mountPortalAssist(candidate, portal);
    mountDashboard(candidate, pool, local.discoveryRestoreHold === true);
    mountDiscovery(candidate, pool, local.discoveryRestoreHold === true, portal.isActive, local.mailAlerts,
      () => { agent?.stop("paused"); if (overnight) void overnight.disconnect().catch(() => {}); });
    mountLeads(candidate, pool);
  }
  candidate.use("/profile", createProfileRouter(createProfileService(createCandidateTransaction(pool))));
  api.use(candidate);
  app.use("/api/v1", api);
  if (local) {
    app.use("/assets", express.static(join(local.frontend, "assets"), { immutable: true, maxAge: "1y", index: false }));
    app.get(["/", "/profile", "/documents", "/settings/connections", "/rules", "/approval", "/portal", "/tracker",
      "/dashboard", "/job-search", "/study", "/automation", "/sources", "/freelancer", "/facebook"],
      (_request, response, next) => {
        response.setHeader("Cache-Control", "no-cache");
        response.setHeader("Content-Security-Policy", [
          "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
          "img-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
        ].join("; "));
        response.sendFile(join(local.frontend, "index.html"), error => { if (error) next(error); });
      });
  }
  app.use((_request, _response, next) => next(new HttpError(404, "not_found", "The requested resource was not found.")));
  app.use(handleHttpError);
  return app;
}
