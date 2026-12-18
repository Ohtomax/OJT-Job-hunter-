import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Agent } from "undici";
import { DiscoveryFeedError, retryAfter } from "./licensed-json-feed.js";

const maxBytes = 2 * 1024 * 1024;
const maxTime = 15_000;
const denied = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) denied.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) denied.addSubnet(address, prefix, "ipv6");

type Address = { address: string; family: number };
type Target = { origin: string; path: string };
type SourceResponse = Pick<Response, "status" | "headers" | "body">;
type Open = (url: URL, address: Address, accept: string, signal: AbortSignal) =>
  Promise<{ response: SourceResponse; close: () => Promise<void> }>;

function publicAddress(candidate: Address): boolean {
  const { address, family } = candidate;
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !denied.check(address, "ipv4");
  return family === 6 && globalV6.check(address, "ipv6") && !denied.check(address, "ipv6");
}

async function openPinned(url: URL, address: Address, accept: string, signal: AbortSignal) {
  // Keep the original hostname for TLS verification and HTTP routing. The dispatcher
  // supplies only the resolved address that already passed the outbound policy.
  const dispatcher = new Agent({ connect: {
    autoSelectFamily: false,
    lookup: (_hostname, _options, complete) => complete(null, address.address, address.family),
  } });
  const close = async () => { await dispatcher.destroy().catch(() => {}); };
  try {
    const options = { dispatcher, redirect: "manual", headers: { Accept: accept }, signal } as const;
    return { response: await fetch(url, options), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function readBounded(response: SourceResponse) {
  const { status, headers } = response;
  if (status >= 300 && status < 400) throw new DiscoveryFeedError("source_redirect_denied", null);
  if (status === 429) throw new DiscoveryFeedError("provider_throttled", retryAfter(headers.get("retry-after")));
  if (status === 401 || status === 403) throw new DiscoveryFeedError("provider_authorization_required", null);
  if (status >= 500) throw new DiscoveryFeedError("provider_unavailable", retryAfter(headers.get("retry-after")));
  if (status !== 200 || !response.body) throw new DiscoveryFeedError("invalid_feed", null);

  const read = response.body.getReader();
  const decoder = new TextDecoder("utf8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const part = await read.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new DiscoveryFeedError("feed_page_too_large", null);
      text += decoder.decode(part.value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new DiscoveryFeedError("invalid_feed", null);
    }
    throw error;
  } finally {
    await read.cancel().catch(() => {});
    read.releaseLock();
  }
}

export function createSourceReader({
  resolve = (hostname: string) => lookup(hostname, { all: true, order: "verbatim" }),
  open = openPinned as Open,
}: {
  resolve?: (hostname: string) => Promise<Address[]>;
  open?: Open;
} = {}) {
  return async (targets: readonly Target[], url: URL, accept: string, cancellation?: AbortSignal) => {
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash
        || !targets.some(target => target.origin === url.origin && target.path === url.pathname)) {
      throw new DiscoveryFeedError("source_destination_denied", null);
    }
    const timeout = AbortSignal.timeout(maxTime);
    const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
    const addresses = await resolveWithSignal(resolve(url.hostname), signal);
    if (!addresses.length || addresses.some(candidate => !publicAddress(candidate))) {
      throw new DiscoveryFeedError("source_destination_denied", null);
    }
    signal.throwIfAborted();
    const { response, close } = await open(url, addresses[0], accept, signal);
    try {
      if (url.hostname === "www.linkedin.com" && response.status === 999) {
        throw new DiscoveryFeedError("provider_authorization_required", null);
      }
      return await readBounded(response);
    } catch (error) {
      if (error instanceof DiscoveryFeedError) error.httpStatus = response.status;
      throw error;
    } finally {
      await response.body?.cancel().catch(() => {});
      await close();
    }
  };
}

async function resolveWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel: () => void = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
