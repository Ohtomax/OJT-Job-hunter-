import assert from "node:assert/strict";
import { test } from "node:test";
import { createSourceReader } from "../dist/adapters/source-http.js";

const origin = "https://jobs.example.com";
const targets = [{ origin, path: "/jobs" }];
const address = { address: "8.8.8.8", family: 4 };
const readError = code => error => error.code === code;
function body(status, chunks, headers) {
  let closed = false;
  return {
    response: new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
        controller.close();
      },
    }), { status, headers }),
    get closed() { return closed; },
    close: async () => { closed = true; },
  };
}

test("readers bind TLS and authority to an approved host while connecting to the checked address", async () => {
  let resolves = 0;
  let opens = 0;
  const read = createSourceReader({
    resolve: async host => {
      resolves += 1;
      assert.equal(host, "jobs.example.com");
      return [address];
    },
    open: async (url, pinned, accept, signal) => {
      opens += 1;
      assert.deepEqual(pinned, address);
      assert.equal(url.hostname, "jobs.example.com");
      assert.equal(url.href, `${origin}/jobs?limit=10`);
      assert.equal(accept, "application/json");
      assert.equal(signal.aborted, false);
      return body(200, ["[", "]"]);
    },
  });
  assert.equal(await read(targets, new URL(`${origin}/jobs?limit=10`), "application/json"), "[]");
  for (const url of ["http://jobs.example.com/jobs", `${origin}/private`, "https://other.example.com/jobs"]) {
    await assert.rejects(read(targets, new URL(url), "application/json"), readError("source_destination_denied"));
  }
  assert.equal(resolves, 1);
  assert.equal(opens, 1);
});

test("nonpublic, scoped and mixed DNS answers never reach the transport", async () => {
  for (const [candidate, family] of [
    ["127.0.0.1", 4], ["169.254.169.254", 4], ["100.64.0.1", 4], ["192.0.2.1", 4], ["240.0.0.1", 4],
    ["::ffff:8.8.8.8", 6], ["::1", 6], ["fe80::1%lo0", 6], ["2001:db8::3", 6], ["fc00::1", 6],
  ]) {
    const read = createSourceReader({
      resolve: async () => [address, { address: candidate, family }],
      open: async () => assert.fail("transport reached for a denied destination"),
    });
    await assert.rejects(read(targets, new URL(`${origin}/jobs`), "application/json"), readError("source_destination_denied"));
  }
});

test("the transport refuses redirects, honors retry advice, validates decoding and caps streamed bytes", async () => {
  for (const [result, error] of [
    [body(302, [], { location: "http://127.0.0.1/" }), "source_redirect_denied"],
    [body(429, [], { "retry-after": "75" }), "provider_throttled"],
    [body(200, ["a".repeat(2 * 1024 * 1024), "b"]), "feed_page_too_large"],
    [body(200, [Uint8Array.from([0xff])]), "invalid_feed"],
  ]) {
    const read = createSourceReader({ resolve: async () => [address], open: async () => result });
    await assert.rejects(read(targets, new URL(`${origin}/jobs`), "application/json"), cause => {
      assert.equal(cause.code, error);
      if (error === "provider_throttled") assert.equal(cause.retrySeconds, 75);
      return true;
    });
    assert.equal(result.closed, true);
  }
});

test("a LinkedIn access denial stops the scan without a transient retry", async () => {
  const url = new URL("https://www.linkedin.com/jobs/search/");
  const read = createSourceReader({
    resolve: async () => [address],
    open: async () => ({ response: { status: 999, headers: new Headers(), body: null }, close: async () => {} }),
  });
  await assert.rejects(read([{ origin: url.origin, path: url.pathname }], url, "text/html"),
    { code: "provider_authorization_required", retrySeconds: null });
});
