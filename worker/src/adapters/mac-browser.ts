import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

const sandboxExecutable = "/usr/bin/sandbox-exec";
const installedChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
let browserSlotInUse = false;

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const sandboxPath = (value: string) => JSON.stringify(value);

export function macBrowserPolicy(paths: { temporaryRoot: string; installation: string; workspace: string; home: string }) {
  const { temporaryRoot, installation, workspace, home } = paths;
  return `(version 1)
(allow default)
(deny network*)
(allow network-bind (local unix-socket (subpath ${sandboxPath(temporaryRoot)})))
(deny file-read* (subpath ${sandboxPath(home)}) (subpath "/Volumes"))
(allow file-read* (subpath ${sandboxPath(installation)}))
(deny file-read* (subpath ${sandboxPath(workspace)}))
(deny file-write*)
(allow file-write* (subpath ${sandboxPath(temporaryRoot)}) (literal "/dev/null"))
`;
}

async function resolveBrowserBinary(executable?: string) {
  if (executable !== undefined) return realpath(executable);
  // Select once before launch. A sandbox or display failure must stop this run.
  try {
    return await realpath(installedChrome);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    return realpath(chromium.executablePath());
  }
}

export async function openMacBrowser(mode: "background" | "visible", executable?: string) {
  if (process.platform !== "darwin") throw new DiscoveryFeedError("browser_confinement_unavailable", null);
  if (browserSlotInUse) throw new DiscoveryFeedError("browser_busy", 60);
  browserSlotInUse = true;
  let sessionDir: string | undefined;
  try {
    const temporaryRoot = await realpath(tmpdir());
    await access(sandboxExecutable);
    const binary = await resolveBrowserBinary(executable);
    const bundle = binary.match(/^(.+?\.app)\/Contents\/MacOS\/[^/]+$/)?.[1];
    if (!bundle && !binary.endsWith("/chrome-headless-shell")) throw new Error("Unsupported Chromium installation.");
    sessionDir = await mkdtemp(join(temporaryRoot, "ojt-browser-"));
    const profile = join(sessionDir, "browser.sb");
    const wrapper = join(sessionDir, "browser");
    await writeFile(profile, macBrowserPolicy({
      temporaryRoot, installation: bundle ?? dirname(binary), workspace: await realpath(resolve(repoRoot)), home: homedir(),
    }), { mode: 0o600 });
    await writeFile(wrapper, `#!/bin/sh
exec ${sandboxExecutable} -f ${quoteShell(profile)} ${quoteShell(binary)} "$@"
`, { mode: 0o700 });

    const browser = await chromium.launch({
      executablePath: wrapper,
      headless: mode === "background",
      // The host profile confines every browser process. Nested Chromium seatbelt
      // profiles fail to start renderers under this outer macOS policy.
      chromiumSandbox: false,
      args: ["--disable-gpu", "--disable-quic", "--disable-plugins"],
      env: { PATH: "/usr/bin:/bin", HOME: sessionDir, TMPDIR: sessionDir },
      timeout: 12_000,
    });
    const ownedDir = sessionDir;
    let cleanup: Promise<void> | undefined;
    const close = () => cleanup ??= (async () => {
      try {
        await browser.close();
      } finally {
        await rm(ownedDir, { recursive: true, force: true });
        browserSlotInUse = false;
      }
    })();
    return { browser, close };
  } catch {
    if (sessionDir) await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    browserSlotInUse = false;
    throw new DiscoveryFeedError(mode === "visible" ? "display_unavailable" : "browser_confinement_unavailable", null);
  }
}
