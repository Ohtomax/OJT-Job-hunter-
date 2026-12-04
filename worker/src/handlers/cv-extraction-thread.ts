import { parentPort, workerData } from "node:worker_threads";
import { extractCv, InvalidCv } from "./cv-extraction.js";

const { bytes, mediaType } = workerData as { bytes: Uint8Array; mediaType: string };
try {
  parentPort?.postMessage(await extractCv(bytes, mediaType));
} catch (error) {
  parentPort?.postMessage({ failure: error instanceof InvalidCv ? error.code : "unsafe_document" });
}
