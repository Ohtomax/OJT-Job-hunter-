import assert from "node:assert/strict";
import { test } from "node:test";
import { readOutput } from "../dist/integrations/chatgpt-response.js";

const delta = text => ({ type: "response.output_text.delta", delta: text });
const message = text => ({ type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] });
const completed = (...output) => ({ type: "response.completed", response: { status: "completed", output } });
const frame = event => "data: " + JSON.stringify(event) + "\n\n";
function stream(chunks, contentType = "text/event-stream") {
  const encoder = new TextEncoder();
  return readOutput(new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    controller.close();
  } }), { headers: { "Content-Type": contentType } }));
}

test("final assistant text recovers absent or partial deltas and preserves citation items", async () => {
  const final = message("Part-time ");
  final.content.push({ type: "output_text", text: "developer", annotations: [{ type: "url_citation" }] });
  const items = [{ type: "web_search_call", status: "completed" }, final];
  for (const prefix of ["", frame(delta("Part")), frame(delta("Part-time developer"))]) {
    assert.deepEqual(await stream([prefix, frame(completed(...items))]), { text: "Part-time developer", items });
  }
  const tool = completed(items[0]);
  assert.deepEqual(await stream([frame(tool)]), { text: "", items: tool.response.output });
});

test("CR, LF and split CRLF boundaries handle comments, multiline data and chunked deltas", async () => {
  for (const newline of ["\r", "\n", "\r\n"]) {
    const data = [":keep-alive", "", 'data: {"type":"response.output_text.delta",', 'data: "delta":"Café"}',
      "", 'data: {"type":"response.completed"}', "", ""].join(newline);
    assert.equal((await stream([...data], "Text/Event-Stream; charset=utf-8")).text, "Café");
  }
  await assert.rejects(stream(['data: {"type":"response.completed"}\r', '\n']), { category: "interrupted" });
});

test("terminal failures never release partial text or provider details", async () => {
  const privateText = "synthetic private content";
  const refused = message("placeholder");
  refused.content = [{ type: "refusal", refusal: privateText }];
  for (const [end, reason] of [
    ["", /interrupted/i],
    ["data: [DONE]\n\n", /interrupted/i],
    [frame({ type: "response.output_text.done", text: privateText }), /interrupted/i],
    [frame({ type: "response.incomplete" }), /incomplete/i],
    [frame({ type: "response.completed", response: { status: "incomplete" } }), /incomplete/i],
    [frame(completed()), /no text/i],
    [frame(completed(null)), /format/i],
    [frame({ type: "response.refusal.done", refusal: privateText }), /declined/i],
    [frame(completed({ ...message(privateText), status: "incomplete" })), /incomplete/i],
    [frame(completed(refused)), /declined/i],
    [frame(completed(message(""))), /no text/i],
    [frame(completed({ ...message(privateText), role: "user" })), /format/i],
    ["data: " + privateText + "\n\n", /format/i],
  ]) {
    await assert.rejects(stream([frame(delta(privateText)), end]), error => {
      assert.equal(error.status, 502);
      assert.equal(error.code, "chatgpt_result_invalid");
      assert.match(error.message, reason);
      assert.ok(!error.message.includes(privateText));
      return true;
    });
  }
});

test("stream and output limits cover final messages as well as deltas", async () => {
  const limit = "x".repeat(12_000);
  assert.equal((await stream([frame(completed(message(limit)))])).text, limit);
  for (const data of [frame(completed(message(limit), message("!"))), frame(delta(limit + "!")), "x".repeat(512_001)]) {
    await assert.rejects(stream([data]), /size limit/i);
  }
  await assert.rejects(stream([frame(completed(message(limit)))], "text/event-stream-other"), /event stream/i);
});

test("event framing survives generic or missing content types across chunks", async () => {
  const body = "event: response.completed\n" + frame(completed(message("ok")));
  for (const type of ["application/json", "text/plain", "application/octet-stream", ""]) {
    assert.equal((await stream([...body], type)).text, "ok");
  }
  assert.equal((await readOutput(new Response(new TextEncoder().encode(body)))).text, "ok");
  await assert.rejects(stream([frame(delta("partial"))], "application/json"), { category: "interrupted" });
});

test("completed JSON objects and events retain citations and enforce output limits", async () => {
  const final = completed(message("answer"));
  final.response.output[0].content[0].annotations = [{ type: "url_citation" }];
  for (const value of [final, final.response]) {
    const data = JSON.stringify(value);
    assert.deepEqual(await stream(["  ", data.slice(0, 3), data.slice(3)], "application/json; charset=utf-8"),
      { text: "answer", items: final.response.output });
  }
  await assert.rejects(stream([JSON.stringify(completed(message("a".repeat(12001))))], "application/json"), /size limit/i);
  await assert.rejects(stream(["{", " ".repeat(512000)], "application/json"), /size limit/i);
});

test("non-stream errors distinguish formats without leaking content or accepting partial JSON", async () => {
  const privateText = "private diagnostic";
  for (const [type, data, expected] of [
    ["application/json", "", /empty response/i],
    ["text/html", privateText, /HTML/i],
    ["application/octet-stream", privateText, /unexpected/i],
    ["application/json", '{"text":"private diagnostic"', /JSON/i],
    ["application/json", JSON.stringify({ output: [message(privateText)] }), /JSON/i],
    ["application/json", JSON.stringify({ type: "response.output_text.delta", delta: privateText }), /JSON/i],
    ["application/json", JSON.stringify({ status: "incomplete", output: [message(privateText)] }), /incomplete/i],
    ["application/json", JSON.stringify({ error: { code: "rate_limit_exceeded", message: privateText } }), /limited/i],
  ]) {
    await assert.rejects(stream([data], type), error => {
      assert.match(error.message, expected);
      assert.ok(!error.message.includes(privateText));
      return true;
    });
  }
  await assert.rejects(readOutput(new Response(null, { status: 204 })), /empty response/i);
});
