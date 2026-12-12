import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SparkRayClient,
  SparkRayInsufficientBalanceError,
  SparkRayStreamError,
  SparkRayStreamInterruptedError,
  SparkRayTimeoutError,
  SparkRayTransportError,
} from "../src/index.js";

function sse(chunks: string[], { close = true, status = 200 } = {}): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (close) controller.close();
      },
    }),
    {
      status,
      headers: { "Content-Type": "text/event-stream", "X-SparkRay-Task-Id": "sr_stream", "X-SparkRay-Request-Id": "req_stream" },
    },
  );
}

function delta(content: string): string {
  return `data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content } }] })}\n\n`;
}

function client(responses: Array<Response | (() => Response)>, extra: ConstructorParameters<typeof SparkRayClient>[0] = {}) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const sdk = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4013",
    maxRetries: 2,
    sleep: () => assert.fail("a stream is never retried"),
    fetch: (input, init) => {
      calls.push({ url: String(input), init });
      const next = responses.shift();
      assert.ok(next, "unexpected request");
      return Promise.resolve(typeof next === "function" ? next() : next);
    },
    ...extra,
  });
  return { sdk, calls };
}

const request = { model: "example/text-model", input: { messages: [{ role: "user", content: "hi" }] } };

void test("a stream yields chat-completion chunks and accumulates the text until [DONE]", async () => {
  const { sdk, calls } = client([sse([": keep-alive\n\n", delta("Hel"), delta("lo"), "data: [DONE]\n\n", delta("ignored")])]);
  const stream = await sdk.streamTask(request, { idempotencyKey: "stream-1" });
  assert.equal(stream.taskId, "sr_stream");
  assert.equal(stream.requestId, "req_stream");
  const seen: unknown[] = [];
  for await (const chunk of stream) seen.push(chunk);
  assert.equal(seen.length, 2);
  assert.equal(stream.text, "Hello");
  assert.equal(stream.done, true);
  assert.equal(calls[0]?.url, "http://127.0.0.1:4013/api/v1/jobs/stream");
  assert.deepEqual(JSON.parse(calls[0]?.init?.body as string), request);
  const headers = new Headers(calls[0]?.init?.headers);
  assert.equal(headers.get("accept"), "text/event-stream");
  assert.equal(headers.get("idempotency-key"), "stream-1");
  assert.throws(() => stream[Symbol.asyncIterator](), TypeError);
});

void test("chunks split mid-line and CRLF line endings are reassembled", async () => {
  const body = delta("ab").replaceAll("\n", "\r\n") + "data: [DONE]\r\n\r\n";
  const parts = [body.slice(0, 7), body.slice(7, 30), body.slice(30, body.indexOf("\r\n") + 1), body.slice(body.indexOf("\r\n") + 1)];
  const { sdk } = client([sse(parts)]);
  assert.equal(await (await sdk.streamTask(request)).collectText(), "ab");
});

void test("a JSON error before the stream starts becomes a typed API error, not a parse crash", async () => {
  const { sdk, calls } = client([
    Response.json({ code: 40201, msg: "insufficient balance", request_id: "req_402" }, { status: 402 }),
  ]);
  await assert.rejects(sdk.streamTask(request), (error: unknown) => {
    assert.ok(error instanceof SparkRayInsufficientBalanceError);
    assert.equal(error.requestId, "req_402");
    return true;
  });
  assert.equal(calls.length, 1);
});

void test("a 503 before the stream starts is never retried", async () => {
  const { sdk, calls } = client([Response.json({ code: 503, msg: "unavailable" }, { status: 503 })]);
  await assert.rejects(sdk.streamTask(request), { name: "SparkRayServerError", status: 503 });
  assert.equal(calls.length, 1);
});

void test("a 200 that is not an event stream is refused", async () => {
  const { sdk } = client([Response.json({ code: 200, msg: "success", data: {} })]);
  await assert.rejects(sdk.streamTask(request), (error: unknown) => {
    assert.ok(error instanceof SparkRayStreamError);
    assert.match(error.message, /text\/event-stream/);
    return true;
  });
});

void test("an error object inside a data line raises a stream error with the partial text", async () => {
  const { sdk } = client([
    sse([delta("partial "), `data: ${JSON.stringify({ error: { message: "upstream failed", type: "api_error" } })}\n\n`]),
  ]);
  const stream = await sdk.streamTask(request);
  await assert.rejects(stream.collectText(), (error: unknown) => {
    assert.ok(error instanceof SparkRayStreamError);
    assert.ok(!(error instanceof SparkRayStreamInterruptedError));
    assert.equal(error.partialText, "partial ");
    assert.equal(error.taskId, "sr_stream");
    assert.deepEqual(error.detail, { message: "upstream failed", type: "api_error" });
    return true;
  });
});

void test("EOF without [DONE] is an interrupted stream exposing the partial text and the task ID", async () => {
  const { sdk, calls } = client([sse([delta("half an ans")])]);
  const stream = await sdk.streamTask(request);
  await assert.rejects(stream.collectText(), (error: unknown) => {
    assert.ok(error instanceof SparkRayStreamInterruptedError);
    assert.equal(error.partialText, "half an ans");
    assert.equal(error.taskId, "sr_stream");
    return true;
  });
  assert.equal(calls.length, 1, "an interrupted stream is not retried");
});

void test("a connection reset mid-stream is an interrupted stream too", async () => {
  const encoder = new TextEncoder();
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls === 1) controller.enqueue(encoder.encode(delta("so far")));
      else controller.error(new TypeError("terminated"));
    },
  });
  const { sdk } = client([new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } })]);
  const stream = await sdk.streamTask(request);
  await assert.rejects(stream.collectText(), (error: unknown) => {
    assert.ok(error instanceof SparkRayStreamInterruptedError);
    assert.equal(error.partialText, "so far");
    assert.ok(error.cause instanceof SparkRayTransportError);
    return true;
  });
});

void test("a stalled stream times out between reads and keeps what arrived", async () => {
  const { sdk } = client([sse([delta("slow")], { close: false })], { timeoutMs: 20 });
  const stream = await sdk.streamTask(request);
  await assert.rejects(stream.collectText(), (error: unknown) => {
    assert.ok(error instanceof SparkRayStreamInterruptedError);
    assert.equal(error.partialText, "slow");
    assert.ok(error.cause instanceof SparkRayTimeoutError);
    return true;
  });
});

void test("a chunk that is not JSON raises a stream error", async () => {
  const { sdk } = client([sse(["data: {not json\n\n"])]);
  await assert.rejects((await sdk.streamTask(request)).collectText(), SparkRayStreamError);
});

void test("breaking out early releases the connection", async () => {
  let canceled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(delta("one") + delta("two")));
    },
    cancel() {
      canceled = true;
    },
  });
  const { sdk } = client([new Response(body, { headers: { "content-type": "text/event-stream" } })]);
  const stream = await sdk.streamTask(request);
  for await (const _chunk of stream) break;
  assert.equal(canceled, true);
  assert.equal(stream.text, "one");
});
