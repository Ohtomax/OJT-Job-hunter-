import { HttpError } from "../../http/errors.js";
import type { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { patchProfile, provisionProfile, readProfile } from "./profile-repository.js";
import type { ProfilePatch } from "./profile-validator.js";

export function createProfileService(run: ReturnType<typeof createCandidateTransaction>) {
  return {
    get: (identity: CandidateIdentity) => run(identity, async (database) => {
      await provisionProfile(database);
      return readProfile(database, identity.userId);
    }),
    patch: (identity: CandidateIdentity, patch: ProfilePatch) => run(identity, async (database) => {
      await provisionProfile(database);
      try {
        if (!await patchProfile(database, patch)) {
          throw new HttpError(409, "version_conflict", "This profile changed. Refresh and try again.");
        }
      } catch (cause) {
        if (cause && typeof cause === "object" && "code" in cause && cause.code === "22023") {
          throw new HttpError(422, "invalid_profile", "Check the profile fields and try again.", {
            time_zone: ["Use an IANA time zone."],
          });
        }
        throw cause;
      }
      return readProfile(database, identity.userId);
    }),
  };
}
