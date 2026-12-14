import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { alertSources } from "../../dist/adapters/alert-catalog.js";
import { fingerprintAlert } from "../../dist/adapters/alert-spool.js";

const snippets = {
  linkedin: "Title: Web intern\nEmployer: Fixture employer\nListing: https://linkedin.example.test/jobs/view/101\nDescription: Requirements include TypeScript and React.\nApply: https://linkedin.example.test/jobs/view/101/apply",
  jobstreet: "Title: Web intern\nEmployer: Fixture employer\nListing: https://jobstreet.example.test/job/211\nDescription: Requirements include TypeScript and React.\nApply: https://jobstreet.example.test/job/211/apply",
  freelancer: "Title: Build a website\nDescription: Build a booking website for our clinic.\nLink: https://freelancer.example.test/projects/web-design/request-401\nBudget: USD 500–1,200 fixed price",
  facebook: "Link: https://facebook.example.test/groups/10001/posts/21\nPreview: LF gagawa ng website para sa clinic. Comment lang.\nBudget: ₱15k–25k",
};

const [root, batch, scenario] = process.argv.slice(2);
if (!["absent", "unrelated", "sparse", "usable"].includes(scenario)) throw new Error("Unknown fixture scenario");
for (const { policy } of alertSources()) {
  const { id, alert_channel: channel } = policy;
  const event = scenario === "absent" ? null : {
    rule: scenario === "unrelated" ? "unrelated_fixture_rule" : channel.rule,
    authenticated_sender: channel.sender,
    template: channel.template,
    preview: scenario === "sparse" ? "New activity is available." : snippets[policy.platform],
  };
  if (!event || event.rule !== channel.rule || event.authenticated_sender !== channel.sender || event.template !== channel.template) continue;
  const directory = join(root, id);
  const delivery = `${batch}-${id}`;
  const name = fingerprintAlert(id, delivery);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  await writeFile(temporary, JSON.stringify({
    version: 1, source: id, delivery_id: delivery, received_at: new Date().toISOString(),
    provenance: { rule: event.rule, authenticated_sender: event.authenticated_sender, template: event.template },
    content: event.preview, format: "text",
  }), { mode: 0o600, flag: "wx" });
  await rename(temporary, join(directory, `${name}.json`));
}
