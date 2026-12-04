import express from "express";
import type { Pool } from "pg";
import { createCandidateTransaction } from "../integrations/candidate-transaction.js";
import { requireCandidate, type CandidateAuthenticator } from "../middleware/candidate-auth.js";
import { createProfileRouter } from "../modules/profile/profile-router.js";
import { createProfileService } from "../modules/profile/profile-service.js";
import { handleHttpError, requestContext } from "./errors.js";
import { mountHealthProbes } from "./health.js";

export function createApp({ pool, authenticate }: {
  pool: Pick<Pool, "connect" | "query">;
  authenticate: CandidateAuthenticator;
}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestContext);
  mountHealthProbes(app, pool);
  app.use("/api/v1/profile", requireCandidate(authenticate), express.json({ limit: "512kb" }),
    createProfileRouter(createProfileService(createCandidateTransaction(pool))),
  );
  app.use(handleHttpError);
  return app;
}
