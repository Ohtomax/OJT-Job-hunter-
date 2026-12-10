import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { checkDocker, compose, docker, project, serviceSettings } from "./local-services.mjs";
import { withWorkspaceLock } from "./local-state-lock.mjs";

const stateDir = fileURLToPath(new URL("../.local", import.meta.url));
const credentialFile = join(stateDir, "credentials.json");
const erasure = join(stateDir, "erase-pending");
const restored = join(stateDir, "restore-fixture");
const restorePending = join(stateDir, "restore-pending");
const volumes = ["database", "files"];
const archives = ["database.tar.gz", "files.tar.gz", "credentials.json"];

async function exists(path) {
  try { await stat(path); return true; } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function volumeName(volume) { return `${project}_${volume}`; }
function volumePresent(volume) {
  return docker(["volume", "inspect", volumeName(volume)], { quiet: true, optional: true }) !== null;
}

function requireStopped() {
  const running = docker(["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`]);
  if (running) throw new Error("Stop the local workspace and its containers before maintenance.");
}

async function archive(volume, path, restore = false) {
  const mount = `type=volume,source=${volumeName(volume)},target=/data${restore ? "" : ",readonly"}`;
  const args = ["run", "--rm", "-i", "--network", "none", "--mount", mount, "redis:7.4-alpine", "tar",
    restore ? "-xzpf" : "-czpf", "-", "-C", "/data"];
  if (!restore) args.push(".");
  const child = spawn("docker", args, { stdio: [restore ? "pipe" : "ignore", restore ? "ignore" : "pipe", "inherit"] });
  const completed = new Promise((accept, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? accept() : reject(new Error(`Could not process the ${volume} volume.`)));
  });
  const stream = restore ? pipeline(createReadStream(path), child.stdin)
    : pipeline(child.stdout, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  await Promise.all([completed, stream]);
}

async function backup(destination) {
  if (await exists(erasure) || await exists(restorePending)) throw new Error("Finish the pending workspace maintenance before backup.");
  if (!volumes.every(volumePresent) || !await exists(credentialFile)) throw new Error("No initialized workspace was found.");
  await mkdir(destination, { mode: 0o700 });
  for (const volume of volumes) await archive(volume, join(destination, `${volume}.tar.gz`));
  await copyFile(credentialFile, join(destination, "credentials.json"));
  const hashes = {};
  for (const name of archives) hashes[name] = await digest(join(destination, name));
  await writeFile(join(destination, "manifest.json"), JSON.stringify({ version: 1, hashes }, null, 2), { mode: 0o600 });
  console.log(`Verified backup archive hashes at ${destination}`);
}

async function restore(source) {
  if (volumes.some(volumePresent) || await exists(credentialFile) || await exists(erasure) || await exists(restorePending)) {
    throw new Error("Restore requires an empty installation. Existing workspace data is present.");
  }
  const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
  if (manifest.version !== 1) throw new Error("Unsupported backup version.");
  for (const name of archives) {
    if (manifest.hashes?.[name] !== await digest(join(source, name))) throw new Error(`Backup checksum failed for ${name}.`);
  }
  const credentials = await readFile(join(source, "credentials.json"));
  await writeFile(restorePending, "", { flag: "wx", mode: 0o600 });
  await writeFile(credentialFile, credentials, { flag: "wx", mode: 0o600 });
  await writeFile(restored, "", { mode: 0o600 });
  for (const volume of volumes) {
    docker(["volume", "create", "--label", `com.docker.compose.project=${project}`,
      "--label", `com.docker.compose.volume=${volume}`, volumeName(volume)]);
    await archive(volume, join(source, `${volume}.tar.gz`), true);
  }
  await unlink(restorePending);
  console.log("Restored local data. Outbound integrations remain disabled during recovery.");
}

async function erase() {
  if (!await exists(credentialFile) && !await exists(erasure) && !await exists(restorePending)) {
    throw new Error("No initialized workspace was found.");
  }
  await writeFile(erasure, "Remove workspace containers, database and files volumes, then local credentials.\n", { mode: 0o600 });
  if (await exists(credentialFile)) {
    const credentials = JSON.parse(await readFile(credentialFile, "utf8"));
    compose(["down", "--volumes"], { env: serviceSettings(credentials).composeEnv });
  }
  for (const volume of volumes) {
    if (volumePresent(volume)) docker(["volume", "rm", volumeName(volume)]);
    if (volumePresent(volume)) throw new Error(`Could not confirm erasure of the ${volume} volume.`);
  }
  for (const path of [credentialFile, restored, restorePending, erasure]) if (await exists(path)) await unlink(path);
  console.log("Erased the local database, private Storage volume and generated service credentials.");
}

const [operation, argument, ...extra] = process.argv.slice(2);
try {
  if (extra.length || !argument || !["backup", "restore", "erase"].includes(operation)) {
    throw new Error("Use local:backup -- DIRECTORY, local:restore -- DIRECTORY, or local:erase -- --confirm=ERASE-LOCAL-WORKSPACE.");
  }
  if (operation === "erase" && argument !== "--confirm=ERASE-LOCAL-WORKSPACE") {
    throw new Error("Erasure requires --confirm=ERASE-LOCAL-WORKSPACE.");
  }
  checkDocker();
  await withWorkspaceLock(stateDir, async () => {
    requireStopped();
    if (operation === "backup") await backup(resolve(argument));
    if (operation === "restore") await restore(resolve(argument));
    if (operation === "erase") await erase();
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
