import { once } from "node:events";
import { availablePortalAnswer, portalFixture } from "@ojt-job-hunter/domain";
import { openPortalFixture } from "./adapters/portal-fixture.js";

const stop = new AbortController();
for (const event of ["disconnect", "SIGTERM", "SIGINT"] as const) process.once(event, () => stop.abort());
const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(600_000)]);
const say = (message: string) => { if (process.connected) process.send?.(message); };

try {
  const portal = await openPortalFixture(signal);
  if (!portal.ready) say(portal.reason);
  else {
    try {
      const answer = once(process, "message", { signal });
      const closed = portal.page.waitForEvent("close", { timeout: 0 });
      say("prepared");
      const reply = await Promise.race([answer, closed.then(() => [])]);
      if (reply.length) {
        const value = availablePortalAnswer([{ question: portalFixture.question,
          answer: typeof reply[0] === "string" ? reply[0] : null }]);
        if (!value) throw new Error("Missing fixture answer.");
        await portal.fill(value);
        say("handoff");
        await closed;
      }
    } finally { await portal.close(); }
  }
} catch {
  if (!signal.aborted) say("display_unavailable");
} finally {
  if (process.connected) process.disconnect?.();
}
