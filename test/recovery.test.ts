import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mock, test } from "node:test";

import {
  SparkRayApiError,
  SparkRayAuthenticationError,
  SparkRayClient,
  SparkRayEmailNotVerifiedError,
  SparkRayError,
  SparkRayInsufficientBalanceError,
  SparkRayModelUnavailableError,
  SparkRayPermissionError,
  SparkRayRateLimitError,
  SparkRayServerError,
  SparkRaySpendCapExceededError,
  SparkRayTaskFailedError,
  SparkRayTimeoutError,
  SparkRayTransportError,
  SparkRayWaitTimeoutError,
} from "../src/index.js";

type Reply = Response | Error | ((init: RequestInit) => Response | Promise<Response>);
interface Handlers {
  create?: Reply[];
  poll?: Reply[];
}

const MODEL = "example/model/edit";
const payload = { model: MODEL, input: { prompt: "a lighthouse" } };

/** Quotes always succeed; creates and polls follow the script. */
function api(handlers: Handlers, extra: ConstructorParameters<typeof SparkRayClient>[0] = {}) {
  const creates: Array<{ key: string | null; body: unknown }> = [];
  const next = async (queue: Reply[] | undefined, what: string, init: RequestInit): Promise<Response> => {
    const reply = queue?.shift();
    assert.ok(reply, `unexpected ${what}`);
    if (reply instanceof Error) throw reply;
    return typeof reply === "function" ? await reply(init) : reply;
  };
  const transport: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/api/v1/jobs/quote")) {
      return Response.json({ code: 200, data: { amountUsd: "0.050000000", currency: "USD" } });
    }
    if (init.method === "POST") {
      creates.push({ key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(init.body as string) });
      return next(handlers.create, "create", init);
    }
    return next(handlers.poll, "poll", init);
  };
  const client = new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4014",
    fetch: transport,
    maxRetries: 0,
    sleep: () => Promise.resolve(),
    generateIdempotencyKey: () => "generated-key",
    ...extra,
  });
  return { client, creates };
}

const accepted = (taskId = "sr_1", state = "queued"): Response =>
  Response.json({ taskId, model: MODEL, state, estimatedCost: "0.050000000" }, { status: 202 });
const record = (state: string, extra: Record<string, unknown> = {}): Response =>
  Response.json({ taskId: "sr_1", model: MODEL, state, ...extra });
const refusal = (status: number, code: string, message: string, headers: Record<string, string> = {}): Response =>
  Response.json({ error: { message, type: "api_error", code } }, { status, headers });
const hang = (init: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error), { once: true });
  });

/** Runs, and returns what it threw. */
async function thrownBy(run: () => Promise<unknown>): Promise<Error & Partial<SparkRayError>> {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  return assert.fail("expected an error");
}

void test("once run() has a task, every error it throws names the task and the key", async () => {
  class DiskFullError extends Error {}
  const cases: Array<[string, Handlers, Parameters<SparkRayClient["run"]>[1], new (...args: never[]) => Error]> = [
    [
      "401 while polling",
      { poll: [refusal(401, "invalid_api_key", "invalid API key")] },
      {},
      SparkRayAuthenticationError,
    ],
    [
      "403 while polling",
      { poll: [refusal(403, "forbidden", "operation not available to this API key")] },
      {},
      SparkRayPermissionError,
    ],
    ["malformed record", { poll: [Response.json({ hello: "world" })] }, {}, SparkRayApiError],
    ["a page that is not ours", { poll: [new Response("<html></html>", { status: 404 })] }, {}, SparkRayApiError],
    ["local timeout", { poll: [hang] }, { timeoutMs: 20 }, SparkRayWaitTimeoutError],
    ["task failed", { poll: [record("failed", { errorMessage: "upstream error" })] }, {}, SparkRayTaskFailedError],
    [
      "onAccepted threw",
      {},
      {
        onAccepted: () => {
          throw new DiskFullError("disk full");
        },
      },
      DiskFullError,
    ],
    [
      "onUpdate threw",
      { poll: [record("running")] },
      {
        onUpdate: () => {
          throw new DiskFullError("disk full");
        },
      },
      DiskFullError,
    ],
  ];
  for (const [name, handlers, options, type] of cases) {
    const { client, creates } = api({ create: [accepted()], ...handlers });
    const error = await thrownBy(() => client.run(payload, options));
    assert.ok(error instanceof type, `${name}: ${String(error)}`);
    assert.equal(error.taskId, "sr_1", name);
    assert.equal(error.idempotencyKey, "generated-key", name);
    assert.match(error.message, /sr_1/, name);
    assert.equal(creates.length, 1, name);
  }
});

void test("the message after acceptance says the task exists and must not be submitted again", async () => {
  const { client } = api({ create: [accepted()], poll: [refusal(401, "invalid_api_key", "invalid API key")] });
  const error = await thrownBy(() => client.run(payload, { idempotencyKey: "order-7" }));
  assert.equal(
    error.message,
    "invalid API key. Task sr_1 was created and is billed normally. Use this ID to get its result; do not submit it again.",
  );
  assert.ok(error.stack?.includes(error.message), "the printed stack carries the same message");
  assert.equal(error.idempotencyKey, "order-7");
  assert.equal(error.name, "SparkRayAuthenticationError");
});

void test("an abort stays an AbortError, and runs sharing one signal each report their own task", async () => {
  const controller = new AbortController();
  const both = ["sr_a", "sr_b"].map((taskId) => {
    const { client } = api({ create: [accepted(taskId)], poll: [hang] });
    return thrownBy(() => client.run(payload, { signal: controller.signal, idempotencyKey: `key-${taskId}` }));
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const errors = await Promise.all(both);
  for (const [index, taskId] of ["sr_a", "sr_b"].entries()) {
    const error = errors[index]!;
    assert.equal(error.taskId, taskId);
    assert.equal(error.idempotencyKey, `key-${taskId}`);
    assert.ok(error instanceof DOMException);
    assert.equal(error.name, "AbortError");
    assert.equal(error.code, DOMException.ABORT_ERR);
    assert.equal(error.cause, controller.signal.reason);
  }
  assert.equal("taskId" in (controller.signal.reason as object), false, "the caller's own reason is left alone");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

void test("a custom abort reason keeps its class and its own fields", async () => {
  class ShutdownError extends Error {
    override name = "ShutdownError";
    constructor(readonly exitCode: number) {
      super("shutting down");
    }
  }
  const controller = new AbortController();
  const { client } = api({ create: [accepted()], poll: [hang] });
  const pending = thrownBy(() => client.run(payload, { signal: controller.signal }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort(new ShutdownError(7));
  const error = await pending;
  assert.equal(error.taskId, "sr_1");
  assert.ok(error instanceof ShutdownError);
  assert.equal(error.exitCode, 7);
  assert.equal(error.name, "ShutdownError");
});

void test("a create that may have gone through says so, and carries the key and the exact price", async () => {
  const cases: Array<[string, Reply, new (...args: never[]) => Error]> = [
    ["connection lost", new TypeError("fetch failed"), SparkRayTransportError],
    ["no answer in time", hang, SparkRayTimeoutError],
    ["408", refusal(408, "timeout", "request timeout"), SparkRayApiError],
    ["500", refusal(500, "task_creation_failed", "internal error"), SparkRayServerError],
    ["2xx that is not JSON", new Response("<html></html>", { status: 202 }), SparkRayApiError],
    ["2xx without a task ID", Response.json({ state: "queued" }, { status: 202 }), SparkRayApiError],
  ];
  for (const [name, reply, type] of cases) {
    const { client } = api({ create: [reply] }, { timeoutMs: 20 });
    const error = await thrownBy(() => client.run(payload));
    assert.ok(error instanceof type, `${name}: ${String(error)}`);
    assert.equal(error.taskId, undefined, name);
    assert.equal(error.idempotencyKey, "generated-key", name);
    assert.equal(error.outcomeUnknown, true, name);
    assert.match(
      error.message,
      /may already have been created\. Send the same request again unchanged, including expectedCost 0\.050000000, with idempotency key generated-key/,
      name,
    );
  }
});

void test("one lost attempt keeps the outcome open, whatever the last attempt answers", async () => {
  for (const [last, type] of [
    [refusal(429, "rate_limit_exceeded", "rate limit exceeded"), SparkRayRateLimitError],
    [refusal(402, "insufficient_balance", "Your balance is too low"), SparkRayInsufficientBalanceError],
  ] as const) {
    const { client, creates } = api({ create: [new TypeError("fetch failed"), last] }, { maxRetries: 1 });
    const error = await thrownBy(() => client.createTask(payload));
    assert.ok(error instanceof type, String(error));
    assert.equal(error.outcomeUnknown, true);
    assert.match(error.message, /may already have been created/);
    assert.deepEqual(
      creates.map((call) => call.key),
      ["generated-key", "generated-key"],
    );
  }
});

void test("a create that was clearly refused carries the key but claims nothing more", async () => {
  for (const [status, code, message] of [
    [400, "invalid_request", "prompt is required"],
    [402, "insufficient_balance", "Your balance is too low"],
    [409, "invalid_request", "review the updated price"],
    [429, "rate_limit_exceeded", "rate limit exceeded"],
  ] as const) {
    const { client } = api({ create: [refusal(status, code, message)] });
    const error = await thrownBy(() => client.createTask(payload));
    assert.equal(error.message, message);
    assert.equal(error.idempotencyKey, "generated-key");
    assert.equal(error.outcomeUnknown, false);
  }
});

void test("canceling while the create is in flight is an AbortError that carries the key", async () => {
  const controller = new AbortController();
  const { client } = api({ create: [hang] });
  const pending = thrownBy(() => client.createTask(payload, { signal: controller.signal }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const error = await pending;
  assert.equal(error.name, "AbortError");
  assert.equal(error.idempotencyKey, "generated-key");
  assert.equal(error.outcomeUnknown, true);

  const before = api({});
  const reason = new Error("never mind");
  const unsent = await thrownBy(() => before.client.createTask(payload, { signal: AbortSignal.abort(reason) }));
  assert.equal(unsent, reason, "nothing was sent, so there is nothing to add");
  assert.equal(before.creates.length, 0);
});

void test("the task ID header is trusted on a broken 2xx and ignored on a refusal", async () => {
  const headers = { "X-SparkRay-Task-Id": "sr_header" };
  const broken = api({ create: [new Response("{", { status: 202, headers })] });
  const kept = await thrownBy(() => broken.client.createTask(payload));
  assert.equal(kept.taskId, "sr_header");
  assert.match(kept.message, /Task sr_header was created and is billed normally/);

  const rejected = api({
    create: [refusal(503, "task_creation_failed", "this model is temporarily unavailable", headers)],
  });
  const error = await thrownBy(() => rejected.client.createTask(payload));
  assert.equal(error.taskId, undefined, "the task behind a refusal was never charged");
  assert.equal(error.outcomeUnknown, true);
});

void test("retryTask hands back its generated key too", async () => {
  const { client } = api({ create: [new TypeError("fetch failed")] });
  const error = await thrownBy(() => client.retryTask("sr_old", { expectedCost: "0.05" }));
  assert.equal(error.idempotencyKey, "generated-key");
  assert.equal(error.outcomeUnknown, true);
});

void test("errors with nothing to report have no empty recovery fields", () => {
  assert.deepEqual(Object.keys(new SparkRayError("plain")), ["name"]);
});

void test("402 and 403 are classified by code first and never retried", async () => {
  const unified = (status: number, code: string, message: string) => refusal(status, code, message);
  const job = (status: number, code: number, msg: string) => Response.json({ code, msg, request_id: "r" }, { status });
  const cases: Array<[Response, new (...args: never[]) => Error, string | undefined]> = [
    [
      unified(402, "insufficient_balance", "Your balance is too low for this request."),
      SparkRayInsufficientBalanceError,
      undefined,
    ],
    [
      unified(402, "insufficient_balance", "Add funds or raise your spend cap."),
      SparkRayInsufficientBalanceError,
      undefined,
    ],
    [job(402, 40201, "Your balance is too low for this request."), SparkRayInsufficientBalanceError, undefined],
    [unified(402, "spend_cap_exceeded", "limit reached"), SparkRaySpendCapExceededError, undefined],
    [job(402, 40202, "limit reached"), SparkRaySpendCapExceededError, undefined],
    [unified(402, "task_creation_failed", "insufficient balance"), SparkRayInsufficientBalanceError, undefined],
    [
      job(403, 40310, "Please verify your email address before continuing."),
      SparkRayEmailNotVerifiedError,
      "forbidden",
    ],
    [job(403, 40303, "not offered"), SparkRayModelUnavailableError, "forbidden"],
    [
      unified(403, "forbidden", "This model isn't available on this account."),
      SparkRayModelUnavailableError,
      "forbidden",
    ],
    [unified(403, "model_not_allowed", "not this one"), SparkRayPermissionError, "model_not_allowed"],
    [unified(403, "forbidden", "client IP not allowed for this API key"), SparkRayPermissionError, "ip_not_allowed"],
    [
      unified(403, "forbidden", "operation not available to this API key"),
      SparkRayPermissionError,
      "missing_capability",
    ],
  ];
  for (const [response, type, kind] of cases) {
    const { client, creates } = api({ create: [response] }, { maxRetries: 3 });
    const error = await thrownBy(() => client.createTask(payload));
    assert.equal(error.constructor, type, String(error));
    assert.equal(creates.length, 1, "never retried");
    if (kind === undefined) continue;
    assert.ok(error instanceof SparkRayPermissionError);
    assert.equal(error.kind, kind);
    if (kind === "forbidden") assert.doesNotMatch(error.message, /lacks the .* permission/);
  }
});

void test("run() aborted with a plain value right after acceptance still reports the task", async () => {
  for (const point of ["onAccepted", "onUpdate"] as const) {
    const { client } = api({ create: [accepted()], poll: [record("running")] });
    const controller = new AbortController();
    const error = await thrownBy(() =>
      client.run(payload, { signal: controller.signal, [point]: () => controller.abort("stop") }),
    );
    assert.ok(error instanceof SparkRayTransportError, point);
    assert.equal(error.cause, "stop");
    assert.equal(error.taskId, "sr_1");
    assert.equal(error.idempotencyKey, "generated-key");
  }
});

void test("a failed enhancePrompt() keeps its key and says what sending it again would do", async () => {
  const job = (status: number, code: number, msg: string, reason?: string): Response =>
    Response.json({ code, msg, data: reason === undefined ? null : { reason } }, { status });
  const replay = /may already be done and charged.*idempotency key generated-key.*without a second charge/;
  const cases: Array<[string, Reply, boolean, RegExp, RegExp | undefined]> = [
    ["lost connection", new TypeError("fetch failed"), true, replay, undefined],
    ["unreadable answer", new Response("<html>", { status: 200 }), true, replay, undefined],
    ["unsettled", job(503, 50300, "could not settle prompt enhancement"), true, replay, undefined],
    [
      "failed and refunded",
      job(503, 50302, "Prompt enhancement failed. You were not charged.", "ENHANCEMENT_FAILED"),
      false,
      /You were not charged\. Use a new idempotency key to try again\.$/,
      /may already/,
    ],
    [
      "not available",
      job(503, 50300, "prompt enhancement is unavailable", "ENHANCEMENT_UNAVAILABLE"),
      false,
      /^prompt enhancement is unavailable$/,
      undefined,
    ],
    [
      "declined",
      job(400, 40000, "This prompt could not be enhanced. You were not charged.", "CONTENT_REJECTED"),
      false,
      /Use a new idempotency key/,
      /may already/,
    ],
    [
      "the key has no finished rewrite",
      job(409, 40900, "request does not match the saved operation", "CONFLICT"),
      true,
      /operation\. A rewrite with idempotency key generated-key is still running, or it failed without a charge\. If it failed, use a new key to try again\.$/,
      /may already/,
    ],
    ["low balance", job(402, 40201, "insufficient balance to enhance prompt"), false, /enhance prompt$/, undefined],
  ];
  for (const [label, reply, unknown, says, never] of cases) {
    const { client, creates } = api({ create: [reply] }, { maxRetries: 2 });
    const error = await thrownBy(() => client.enhancePrompt({ prompt: "sun" }));
    assert.equal(creates.length, 1, `${label}: a paid rewrite is not retried`);
    assert.equal(creates[0]!.key, "generated-key");
    assert.equal(error.idempotencyKey, "generated-key", label);
    assert.equal(error.outcomeUnknown, unknown, label);
    assert.equal(error.taskId, undefined);
    assert.match(error.message, says, label);
    assert.doesNotMatch(error.message, /that task|expectedCost/, label);
    if (never) assert.doesNotMatch(error.message, never, label);
  }
  const controller = new AbortController();
  const { client } = api({ create: [hang] });
  const pending = thrownBy(() => client.enhancePrompt({ prompt: "sun" }, { signal: controller.signal }));
  setImmediate(() => controller.abort());
  const canceled = await pending;
  assert.equal(canceled.name, "AbortError");
  assert.equal(canceled.idempotencyKey, "generated-key");
  assert.equal(canceled.outcomeUnknown, true);
});

void test("a rewrite gets 50 seconds by default; a caller's timeout and other requests are unaffected", async () => {
  const waits = async (timeoutMs: number | undefined, call: (client: SparkRayClient) => Promise<unknown>) => {
    const { client } = api({ create: [hang] }, timeoutMs === undefined ? {} : { timeoutMs });
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const pending = thrownBy(() => call(client));
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.runAll();
      const error = await pending;
      assert.ok(error instanceof SparkRayTimeoutError);
      assert.equal(error.outcomeUnknown, true);
      return error.timeoutMs;
    } finally {
      mock.timers.reset();
    }
  };
  const rewrite = (client: SparkRayClient) => client.enhancePrompt({ prompt: "sun" });
  assert.equal(await waits(undefined, rewrite), 50_000);
  assert.equal(await waits(45_000, rewrite), 45_000);
  assert.equal(await waits(undefined, (client) => client.createTask(payload)), 30_000);
});
