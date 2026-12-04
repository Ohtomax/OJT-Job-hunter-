import { Router } from "express";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createProfileService } from "./profile-service.js";
import { parseProfilePatch } from "./profile-validator.js";

interface CandidateLocals {
  candidate: CandidateIdentity;
}

export function createProfileRouter(service: ReturnType<typeof createProfileService>): Router {
  const profile = Router();
  profile.get<never, unknown, never, never, CandidateLocals>("/", async (_request, response) => {
    response.json(await service.get(response.locals.candidate));
  });
  profile.patch<never, unknown, unknown, never, CandidateLocals>("/", async (request, response) => {
    const update = parseProfilePatch(request.body);
    response.json(await service.patch(response.locals.candidate, update));
  });
  return profile;
}
