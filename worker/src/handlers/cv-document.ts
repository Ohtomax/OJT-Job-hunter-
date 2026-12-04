import { execFile } from "node:child_process";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { ExtractionResult } from "./cv-extraction.js";

export type CvScanner = (bytes: Buffer) => Promise<"clean" | "infected">;

export function createClamScanner(executable: string): CvScanner {
  return async (bytes) => {
    const directory = await mkdtemp(join(tmpdir(), "ojt-cv-scan-"));
    const file = join(directory, "source");
    try {
      await writeFile(file, bytes, { mode: 0o600 });
      return await new Promise((resolve, reject) => {
        execFile(executable, ["--no-summary", "--stdout", "--", file],
          { timeout: 40_000, maxBuffer: 64 * 1024, windowsHide: true }, (error) => {
            if (!error) resolve("clean");
            else if (error.code === 1) resolve("infected");
            else reject(new Error("The CV security scanner is unavailable."));
          },
        );
      });
    } finally {
      await unlink(file).catch(() => {});
      await rmdir(directory).catch(() => {});
    }
  };
}

export function extractCvInWorker(bytes: Buffer, mediaType: string): Promise<ExtractionResult> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./cv-extraction-thread.js", import.meta.url), {
      workerData: { bytes: new Uint8Array(bytes), mediaType },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
    });
    const timer = setTimeout(() => settle({ failure: "document_limits" }), 25_000);
    function settle(result: ExtractionResult) {
      clearTimeout(timer);
      void worker.terminate();
      resolve(result);
    }
    worker.once("message", settle);
    worker.once("error", () => settle({ failure: "unsafe_document" }));
    worker.once("exit", () => settle({ failure: "unsafe_document" }));
  });
}
