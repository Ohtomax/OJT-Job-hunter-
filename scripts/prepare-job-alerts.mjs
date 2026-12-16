import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkAlertRoot } from "../worker/dist/adapters/alert-spool.js";
import { jobAlertChannels } from "../server/dist/integrations/source-catalog.js";

const directory = process.env.OJT_ALERT_INTAKE_PATH || join(homedir(), ".ojt-job-alerts");
const port = Number(process.env.OJT_PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid local port.");
if (process.platform !== "darwin") throw new Error("The Apple Mail rule requires macOS.");
await mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
await checkAlertRoot(directory);
const output = await mkdtemp(join(directory, "rules-"));
const entry = fileURLToPath(new URL("./job-mail.mjs", import.meta.url));
const quote = value => JSON.stringify(String(value));
for (const { id, sender } of jobAlertChannels) {
  const script = `use framework "Foundation"
use scripting additions
using terms from application "Mail"
  on perform mail action with messages deliveries for rule matchedRule
    tell application "Mail"
      if (name of matchedRule as text) is not ${quote(id)} then return
      repeat with incoming in deliveries
        try
          if (message size of incoming) ≤ 1048576 and (extract address from (sender of incoming)) is ${quote(sender)} then
            my deliver((source of incoming) as text)
          end if
        on error
          log "Job notification was unavailable."
        end try
      end repeat
    end tell
  end perform mail action with messages
end using terms from

on deliver(mailSource)
  set dataBytes to (current application's NSString's stringWithString:mailSource)'s dataUsingEncoding:4
  set streamPipe to current application's NSPipe's pipe()
  set producer to current application's NSTask's alloc()'s init()
  producer's setLaunchPath:${quote(process.execPath)}
  producer's setArguments:{${[entry, directory, port, id].map(quote).join(", ")}}
  producer's setStandardInput:streamPipe
  producer's |launch|()
  set writer to streamPipe's fileHandleForWriting()
  writer's writeData:dataBytes
  writer's closeFile()
  producer's waitUntilExit()
  if (producer's terminationStatus() as integer) is not 0 then log "Job notification was not accepted."
end deliver`;
  const path = join(output, id + ".scpt");
  await writeFile(path + ".applescript", script, { mode: 0o600 });
  execFileSync("/usr/bin/osacompile", ["-o", path, path + ".applescript"]);
  console.log(id, sender, path);
}
console.log("Prepared only. Follow docs/LOCAL_WORKSPACE.md to activate the rules in Mail.");
