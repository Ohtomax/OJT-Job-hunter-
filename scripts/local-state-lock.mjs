import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

export async function withWorkspaceLock(stateDir, operation) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "running.lock");
  let lock;
  try {
    lock = await open(path, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = (await readFile(path, "utf8")).trim();
    throw new Error(`The workspace is locked${pid ? ` by PID ${pid}` : ""}. Stop that launcher before starting or maintaining it.`);
  }
  try {
    await lock.writeFile(String(process.pid));
    return await operation();
  } finally {
    await lock.close();
    await unlink(path);
  }
}
