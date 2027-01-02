import assert from "node:assert/strict";
import { test } from "node:test";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  SparkRayApiError,
  SparkRayAuthenticationError,
  SparkRayClient,
  SparkRayConcurrencyLimitError,
  SparkRayConflictError,
  SparkRayGoneError,
  SparkRayIdempotencyConflictError,
  SparkRayInsufficientBalanceError,
  SparkRayInvalidRequestError,
  SparkRayNotFoundError,
  SparkRayPermissionError,
  SparkRayPriceChangedError,
  SparkRayPricingUnavailableError,
  SparkRayRateLimitError,
  SparkRayServerError,
  SparkRaySpendCapExceededError,
  SparkRayTaskFailedError,
  SparkRayUploadError,
  SparkRayWaitTimeoutError,
  collectOutputFiles,
  isReviewPending,
  isTerminal,
  normalizeCreatedTask,
  type TaskRecord,
} from "../src/index.js";

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function envelope(data: unknown, overrides: Record<string, unknown> = {}): Response {
  return Response.json(
    { code: 200, msg: "success", data, request_id: "req_test", ...overrides },
    { status: 200 },
  );
}

function scriptedFetch(
  responses: Array<Response | ((call: FetchCall) => Response | Promise<Response>)>,
): { calls: FetchCall[]; fetch: typeof fetch } {
  const calls: FetchCall[] = [];
  const implementation: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init };
    calls.push(call);
    const next = responses.shift();
    assert.ok(next, `unexpected fetch call to ${call.url}`);
    return typeof next === "function" ? await next(call) : next;
  };
  return { calls, fetch: implementation };
}

function clientWith(
  fetchImplementation: typeof fetch,
  extra: ConstructorParameters<typeof SparkRayClient>[0] = {},
): SparkRayClient {
  return new SparkRayClient({
    apiKey: "sk_test_secret",
    apiBaseUrl: "http://127.0.0.1:4010/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4010",
    fetch: fetchImplementation,
    maxRetries: 0,
    ...extra,
  });
}

/** A bare `/v1/*` success body. */
function bare(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "X-SparkRay-Request-Id": "req_bare", ...headers },
  });
}

/** A `/v1/*` error body. */
function unifiedError(status: number, message: string, type: string, code: string): Response {
  return Response.json(
    { error: { message, type, code, param: null } },
    { status, headers: { "X-SparkRay-Request-Id": "req_unified" } },
  );
}

function record(overrides: Partial<TaskRecord> & { taskId: string }): TaskRecord {
  return {
    model: "example/model/edit",
    state: "queued",
    cost: "0.050000000",
    settled: false,
    createdAt: "2026-12-01T00:00:00Z",
    deadlineAt: "2026-12-01T00:20:00Z",
    contentState: "present",
    retention: { outputsExpireAt: "2026-12-08T00:00:00Z", promptsExpireAt: "2026-12-08T00:00:00Z", source: "platform" },
    ...overrides,
  };
}

function accepted(taskId: string, overrides: Record<string, unknown> = {}): Response {
  return bare(
    {
      taskId,
      id: taskId,
      model: "example/model/edit",
      state: "queued",
      estimatedCost: "0.050000000",
      createdAt: "2026-12-01T00:00:00Z",
      ...overrides,
    },
    202,
  );
}

function quoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    serverTime: "2026-12-01T00:00:00Z",
    model: "example/model/edit",
    amountUsd: "0.050000000",
    amount: "0.050000000",
    currency: "USD",
    unit: "image",
    quantity: "1",
    priceType: "estimate",
    ...overrides,
  };
}

function headerOf(call: FetchCall | undefined, name: string): string | null {
  return new Headers(call?.init?.headers).get(name);
}

function bodyOf(call: FetchCall | undefined): unknown {
  return JSON.parse(call?.init?.body as string);
}

const noSleep = { sleep: () => Promise.resolve() };

void test("balance reads the USD fields as decimal strings and loses no nanodollars", async () => {
  const balance = { balance: "10.000000001", available: "10.000000001", held: "0.050000000", currency: "USD" };
  const mock = scriptedFetch([envelope(balance)]);
  const result = await clientWith(mock.fetch).getBalance();
  assert.deepEqual(result, balance);
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/chat/credit");
});

void test("model, balance, task and download calls match the public routes", async () => {
  const mock = scriptedFetch([
    bare({ object: "list", data: [{ id: "example/model/edit", object: "model", created: 1, owned_by: "example" }] }),
    envelope({ total: 0, items: [] }),
    envelope({ model: "provider/family" }),
    envelope({ balance: "10", available: "10", held: "1", currency: "USD" }),
    bare(record({ taskId: "sr_1", state: "running" })),
    envelope({ key: "out.png", url: "https://storage.example/out", expiresAt: "2026-08-31T00:10:00Z" }),
  ]);
  const client = clientWith(mock.fetch);

  const ids = await client.listModelIds();
  await client.listModels({ modality: "image", search: "a/b", includeSchema: true });
  await client.getModel("provider/family");
  await client.getBalance();
  await client.getTask("sr_1");
  await client.createDownloadUrl("sr_1", "out.png");

  assert.equal(ids.data[0]?.id, "example/model/edit");
  assert.deepEqual(
    mock.calls.map((call) => call.url),
    [
      "http://127.0.0.1:4010/v1/models",
      "http://127.0.0.1:4010/api/v1/models?modality=image&search=a%2Fb&includeSchema=1",
      "http://127.0.0.1:4010/api/v1/models/provider/family",
      "http://127.0.0.1:4010/api/v1/chat/credit",
      "http://127.0.0.1:4010/v1/tasks/sr_1",
      "http://127.0.0.1:4010/api/v1/common/download-url",
    ],
  );
  assert.deepEqual(bodyOf(mock.calls[5]), { taskId: "sr_1", key: "out.png" });
  for (const call of mock.calls) {
    assert.equal(headerOf(call, "authorization"), "Bearer sk_test_secret");
  }
});

void test("createTask posts to /v1/tasks, reads the top-level taskId of the 202 and returns the idempotency key", async () => {
  const mock = scriptedFetch([accepted("sr_create")]);
  const client = clientWith(mock.fetch, { generateIdempotencyKey: () => "generated-key" });

  const result = await client.createTask({
    model: "example/model/edit",
    input: { prompt: "hello", unknownFutureField: true },
    webhookUrl: "https://app.example/hook",
  });

  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/v1/tasks");
  assert.equal(mock.calls[0]?.init?.method, "POST");
  assert.equal(headerOf(mock.calls[0], "idempotency-key"), "generated-key");
  assert.deepEqual(bodyOf(mock.calls[0]), {
    model: "example/model/edit",
    input: { prompt: "hello", unknownFutureField: true },
    webhookUrl: "https://app.example/hook",
  });
  assert.deepEqual(result, {
    taskId: "sr_create",
    state: "queued",
    pendingVerification: false,
    idempotencyKey: "generated-key",
    model: "example/model/edit",
    estimatedCost: "0.050000000",
    createdAt: "2026-12-01T00:00:00Z",
    requestId: "req_bare",
  });
});

void test("a create is retried on 503 and on a network error with the same key and the same body", async () => {
  let attempt = 0;
  const mock = scriptedFetch([
    unifiedError(503, "pricing is temporarily unavailable; please retry shortly", "api_error", "task_creation_failed"),
    () => {
      attempt += 1;
      throw new TypeError("fetch failed");
    },
    accepted("sr_retry"),
  ]);
  const payload = { model: "example/model/edit", input: { prompt: "offline" }, expectedCost: "0.10" };
  const task = await clientWith(mock.fetch, { maxRetries: 2, ...noSleep }).createTask(payload, {
    idempotencyKey: "idem_recover",
  });
  assert.equal(task.taskId, "sr_retry");
  assert.equal(task.idempotencyKey, "idem_recover");
  assert.equal(attempt, 1);
  assert.equal(mock.calls.length, 3);
  for (const call of mock.calls) {
    assert.deepEqual(bodyOf(call), payload);
    assert.equal(headerOf(call, "idempotency-key"), "idem_recover");
  }
});

void test("402, 403, 404 and 409 on create are never retried and map to their classes", async () => {
  const cases = [
    [unifiedError(402, "insufficient balance", "api_error", "task_creation_failed"), SparkRayInsufficientBalanceError],
    [unifiedError(402, "key spend cap exceeded", "api_error", "task_creation_failed"), SparkRaySpendCapExceededError],
    [unifiedError(403, "model not allowed for this API key", "api_error", "task_creation_failed"), SparkRayPermissionError],
    [unifiedError(409, "use a new idempotency key for a different request", "api_error", "task_creation_failed"), SparkRayIdempotencyConflictError],
    [unifiedError(409, "review the updated price", "api_error", "task_creation_failed"), SparkRayPriceChangedError],
    [unifiedError(429, "too many active tasks, wait for a running task to finish", "api_error", "task_creation_failed"), SparkRayConcurrencyLimitError],
  ] as const;
  for (const [response, expected] of cases) {
    const mock = scriptedFetch([response]);
    await assert.rejects(
      clientWith(mock.fetch, { maxRetries: 2, sleep: () => assert.fail("must not sleep") }).createTask({
        model: "example/model/edit",
      }),
      (error: unknown) => {
        assert.ok(error instanceof expected, String(error));
        assert.ok(error instanceof SparkRayApiError);
        assert.equal(error.requestId, "req_unified");
        assert.equal(error.code, "task_creation_failed");
        assert.equal(error.type, "api_error");
        assert.equal(error.dialect, "unified");
        return true;
      },
    );
    assert.equal(mock.calls.length, 1);
  }
});

void test("a 403 model refusal says so, and a missing capability names the permission", async () => {
  const model = scriptedFetch([unifiedError(403, "model not allowed for this API key", "api_error", "task_creation_failed")]);
  await assert.rejects(clientWith(model.fetch).createTask({ model: "m" }), { name: "SparkRayPermissionError", kind: "model_not_allowed" });
  const capability = scriptedFetch([
    Response.json({ code: 403, msg: "forbidden", request_id: "req_cap" }, { status: 403 }),
  ]);
  await assert.rejects(clientWith(capability.fetch).getUsage(), (error: unknown) => {
    assert.ok(error instanceof SparkRayPermissionError);
    assert.equal(error.kind, "missing_capability");
    assert.equal(error.capability, "read_usage");
    assert.match(error.message, /lacks the read_usage permission/);
    assert.doesNotMatch(error.message, /top up|balance/i);
    return true;
  });
  const ip = scriptedFetch([Response.json({ code: 40302, msg: "client IP not allowed", request_id: "r" }, { status: 403 })]);
  await assert.rejects(clientWith(ip.fetch).getBalance(), { name: "SparkRayPermissionError", kind: "ip_not_allowed", code: 40302 });
});

void test("job-surface business codes map to the same classes and keep reason and request ID", async () => {
  const cases = [
    [400, 40004, "unsupported parameter", undefined, SparkRayInvalidRequestError],
    [401, 401, "unauthorized", undefined, SparkRayAuthenticationError],
    [402, 40201, "insufficient balance", undefined, SparkRayInsufficientBalanceError],
    [402, 40202, "spend cap exceeded", undefined, SparkRaySpendCapExceededError],
    [404, 404, "not found", undefined, SparkRayNotFoundError],
    [409, 40901, "price changed", undefined, SparkRayPriceChangedError],
    [409, 409, "retry unavailable", "RETRY_UNAVAILABLE", SparkRayConflictError],
    [410, 410, "gone", undefined, SparkRayGoneError],
    [429, 42901, "too many active tasks", undefined, SparkRayConcurrencyLimitError],
    [500, 500, "internal error", undefined, SparkRayServerError],
  ] as const;
  for (const [status, code, msg, reason, expected] of cases) {
    const mock = scriptedFetch([
      Response.json(
        { code, msg, request_id: "req_job", ...(reason === undefined ? {} : { data: { reason } }) },
        { status },
      ),
    ]);
    await assert.rejects(clientWith(mock.fetch).retryTask("sr_source"), (error: unknown) => {
      assert.ok(error instanceof expected, `${status}/${code}: ${String(error)}`);
      assert.ok(error instanceof SparkRayApiError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      // A 5xx on a create leaves the outcome open, so the message goes on to say how to recover.
      if (status >= 500) assert.ok(error.message.startsWith(`${msg}. `), error.message);
      else assert.equal(error.message, msg);
      assert.equal(error.requestId, "req_job");
      assert.equal(error.reason, reason);
      assert.equal(error.dialect, "job");
      return true;
    });
  }
});

void test("unified auth, rate-limit and catalog errors are typed", async () => {
  const auth = scriptedFetch([unifiedError(401, "invalid api key", "authentication_error", "invalid_api_key")]);
  await assert.rejects(clientWith(auth.fetch).listModelIds(), { name: "SparkRayAuthenticationError", code: "invalid_api_key", status: 401 });
  const rate = scriptedFetch([unifiedError(429, "rate limit exceeded", "rate_limit_error", "rate_limit_exceeded")]);
  await assert.rejects(clientWith(rate.fetch).listModelIds(), { name: "SparkRayRateLimitError", type: "rate_limit_error" });
  const missing = scriptedFetch([unifiedError(404, "task not found", "invalid_request_error", "not_found")]);
  await assert.rejects(clientWith(missing.fetch).getTask("sr_other_key"), { name: "SparkRayNotFoundError", code: "not_found" });
  const upstream = scriptedFetch([unifiedError(502, "model catalog unavailable", "api_error", "upstream_error")]);
  await assert.rejects(clientWith(upstream.fetch).listModelIds(), { name: "SparkRayServerError", status: 502 });
});

void test("structured API errors preserve correlation and rate-limit metadata without the key", async () => {
  const mock = scriptedFetch([
    Response.json(
      { code: 429, msg: "slow down", request_id: "req_rate" },
      {
        status: 429,
        headers: {
          "Retry-After": "2",
          "X-RateLimit-Limit": "60",
          "X-RateLimit-Remaining": "0",
        },
      },
    ),
  ]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayRateLimitError);
    assert.equal(error.status, 429);
    assert.equal(error.code, 429);
    assert.equal(error.requestId, "req_rate");
    assert.equal(error.retryAfterSeconds, 2);
    assert.equal(error.rateLimitLimit, 60);
    assert.equal(error.rateLimitRemaining, 0);
    assert.equal(error.message.includes("sk_test_secret"), false);
    return true;
  });
});

void test("reads honor Retry-After, back off without it, and never retry other 4xx", async () => {
  const delays: number[] = [];
  const mock = scriptedFetch([
    Response.json({ code: 429, msg: "slow down" }, { status: 429, headers: { "Retry-After": "3" } }),
    Response.json({ code: 503, msg: "unavailable" }, { status: 503 }),
    envelope({ balance: "1", available: "1", held: "0", currency: "USD" }),
  ]);
  const client = clientWith(mock.fetch, {
    maxRetries: 2,
    random: () => 0.5,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
  });
  await client.getBalance();
  assert.deepEqual(delays, [3375, 1000]);
  const notFound = scriptedFetch([Response.json({ code: 404, msg: "not found" }, { status: 404 })]);
  await assert.rejects(
    clientWith(notFound.fetch, { maxRetries: 2, sleep: () => assert.fail("must not retry") }).getBalance(),
    SparkRayNotFoundError,
  );
});

void test("a server Retry-After beyond the automatic waiting budget returns the error instead of retrying", async () => {
  const mock = scriptedFetch([
    Response.json(
      { code: 429, msg: "Rate limit exceeded", request_id: "req_rate" },
      { status: 429, headers: { "Retry-After": "61" } },
    ),
  ]);
  const client = clientWith(mock.fetch, {
    maxRetries: 2,
    sleep: () => {
      assert.fail("it must not sleep past the budget");
    },
  });
  await assert.rejects(client.getBalance(), {
    name: "SparkRayRateLimitError",
    status: 429,
    retryAfterSeconds: 61,
  });
  assert.equal(mock.calls.length, 1);
});

void test("too many active tasks is surfaced at once, never retried", async () => {
  const mock = scriptedFetch([
    Response.json({ code: 42901, msg: "too many active tasks", request_id: "r" }, { status: 429, headers: { "Retry-After": "1" } }),
  ]);
  await assert.rejects(
    clientWith(mock.fetch, { maxRetries: 2, sleep: () => assert.fail("must not retry") }).retryTask("sr_x"),
    SparkRayConcurrencyLimitError,
  );
  assert.equal(mock.calls.length, 1);
});

void test("waitForTask polls /v1/tasks/{id} until a terminal state and reports every update", async () => {
  let clock = 0;
  const states: TaskRecord["state"][] = ["queued", "running", "succeeded"];
  const mock = scriptedFetch(
    states.map((state) => bare(record({ taskId: "sr_wait", state, settled: state === "succeeded" }))),
  );
  const observed: TaskRecord["state"][] = [];
  const client = clientWith(mock.fetch, {
    now: () => clock,
    sleep: (milliseconds) => {
      clock += milliseconds;
      return Promise.resolve();
    },
  });

  const task = await client.waitForTask("sr_wait", {
    intervalMs: 100,
    timeoutMs: 1_000,
    onUpdate: (update) => {
      observed.push(update.state);
    },
  });

  assert.equal(task.state, "succeeded");
  assert.deepEqual(observed, states);
  assert.ok(mock.calls.every((call) => call.url === "http://127.0.0.1:4010/v1/tasks/sr_wait"));
});

void test("review_pending is not a failure: the wait keeps polling the same task", async () => {
  let clock = 0;
  const mock = scriptedFetch([
    bare(record({ taskId: "sr_review", state: "queued", errorCode: "review_pending" })),
    bare(record({ taskId: "sr_review", state: "running" })),
    bare(record({ taskId: "sr_review", state: "succeeded", settled: true })),
  ]);
  const client = clientWith(mock.fetch, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  const first = await client.getTask("sr_review");
  assert.equal(isReviewPending(first), true);
  assert.equal(isTerminal(first), false);
  const done = await client.waitForTask("sr_review", { intervalMs: 100, timeoutMs: 5_000 });
  assert.equal(done.state, "succeeded");
  assert.equal(isReviewPending({ state: "failed", errorCode: "review_pending" }), false);
});

void test("a failed task is returned by waitForTask and raised with its details when asked", async () => {
  const failed = record({
    taskId: "sr_fail",
    state: "failed",
    settled: true,
    cost: "0.000000000",
    errorCode: "submission_rejected",
    errorMessage: "rejected before running",
  });
  const mock = scriptedFetch([bare(failed), bare(failed)]);
  const client = clientWith(mock.fetch);
  assert.equal((await client.waitForTask("sr_fail")).state, "failed");
  await assert.rejects(client.waitForTask("sr_fail", { throwOnFailure: true }), (error: unknown) => {
    assert.ok(error instanceof SparkRayTaskFailedError);
    assert.equal(error.taskId, "sr_fail");
    assert.equal(error.errorCode, "submission_rejected");
    assert.equal(error.settled, true);
    assert.equal(error.cost, "0.000000000");
    return true;
  });
});

void test("the default wait ends at deadlineAt plus 60 s with a timeout that carries the task ID", async () => {
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const running = record({ taskId: "sr_slow", state: "running", deadlineAt: "2026-12-01T00:00:10Z" });
  const mock = scriptedFetch(Array.from({ length: 40 }, () => bare(running)));
  const client = clientWith(mock.fetch, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  await assert.rejects(client.waitForTask("sr_slow"), (error: unknown) => {
    assert.ok(error instanceof SparkRayWaitTimeoutError);
    assert.equal(error.taskId, "sr_slow");
    assert.equal(error.lastTask?.state, "running");
    assert.match(error.message, /do not resubmit/);
    return true;
  });
  assert.ok(clock <= Date.parse("2026-12-01T00:01:10Z"));
  assert.ok(mock.calls.every((call) => call.init?.method === "GET"));
});

void test("transient poll errors are retried inside the same wait", async () => {
  let clock = 0;
  const mock = scriptedFetch([
    unifiedError(503, "task history temporarily unavailable", "api_error", "unavailable"),
    () => {
      throw new TypeError("fetch failed");
    },
    bare(record({ taskId: "sr_flaky", state: "succeeded", settled: true })),
  ]);
  const client = clientWith(mock.fetch, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  const task = await client.waitForTask("sr_flaky", { intervalMs: 100, timeoutMs: 10_000 });
  assert.equal(task.state, "succeeded");
  assert.equal(mock.calls.length, 3);
});

void test("run quotes, creates with expectedCost = amountUsd and waits, all under one idempotency key", async () => {
  const result = record({
    taskId: "sr_run",
    state: "succeeded",
    settled: true,
    output: { assets: [{ key: "tasks/result.png", url: "https://cdn.example/result.png" }] },
  });
  const mock = scriptedFetch([
    envelope(quoteBody()),
    accepted("sr_run"),
    bare(record({ taskId: "sr_run", state: "running" })),
    bare(result),
  ]);
  let clock = 0;
  let saved = "";
  const client = clientWith(mock.fetch, {
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
  });
  const task = await client.run(
    { model: "example/model/edit", input: { image_url: "https://cdn.example/input.png" } },
    {
      maxCostUsd: "0.10",
      idempotencyKey: "run-once",
      intervalMs: 100,
      onAccepted: (value) => {
        saved = value.taskId;
        assert.equal(mock.calls.length, 2);
      },
    },
  );
  assert.equal(saved, "sr_run");
  assert.deepEqual(collectOutputFiles(task.output), [
    { key: "tasks/result.png", url: "https://cdn.example/result.png" },
  ]);
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/jobs/quote");
  assert.equal(mock.calls[1]?.url, "http://127.0.0.1:4010/v1/tasks");
  assert.deepEqual(bodyOf(mock.calls[1]), {
    model: "example/model/edit",
    input: { image_url: "https://cdn.example/input.png" },
    expectedCost: "0.050000000",
  });
  assert.equal(headerOf(mock.calls[1], "idempotency-key"), "run-once");
  await assert.rejects(client.run({ model: "model", input: {} }, { timeoutMs: 0 }), TypeError);
  assert.equal(mock.calls.length, 4, "an invalid wait option must not quote or create first");
});

void test("polling backs off progressively from 2 s to 20 s with snappy first 15 s and non-clamped jitter", async () => {
  let clock = 0;
  const delays: number[] = [];
  const mock = scriptedFetch([
    ...Array.from({ length: 8 }, () => bare(record({ taskId: "sr_backoff", state: "running" }))),
    bare(record({ taskId: "sr_backoff", state: "succeeded", output: { assets: [{ pending: true, unavailable: true }] } })),
  ]);
  const client = clientWith(mock.fetch, {
    now: () => clock,
    random: () => 0.5,
    sleep: (ms) => {
      delays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  });
  const task = await client.waitForTask("sr_backoff", { timeoutMs: 300_000 });
  assert.equal(task.state, "succeeded");
  assert.deepEqual(delays, [2000, 3000, 4500, 6750, 10125, 15188, 20000, 20000]);

  // Jitter is applied AFTER clamping, so capped high-attempt polls spread across [15s, 25s] instead of flat 20s.
  const lowDelays: number[] = [];
  const highDelays: number[] = [];
  for (const [rand, out] of [[0, lowDelays], [1, highDelays]] as const) {
    let t = 0;
    const m = scriptedFetch([
      ...Array.from({ length: 8 }, () => bare(record({ taskId: "sr_jitter", state: "running" }))),
      bare(record({ taskId: "sr_jitter", state: "succeeded", settled: true })),
    ]);
    await clientWith(m.fetch, {
      now: () => t,
      random: () => rand,
      sleep: (ms) => {
        out.push(ms);
        t += ms;
        return Promise.resolve();
      },
    }).waitForTask("sr_jitter", { timeoutMs: 300_000 });
  }
  assert.equal(lowDelays.at(-1), 15_000);
  assert.equal(highDelays.at(-1), 25_000);
  assert.notEqual(lowDelays.at(-1), highDelays.at(-1));
});

void test("waitForTask disables inner getTask retries (zero 3x amplification on 429/503)", async () => {
  let clock = 0;
  const delays: number[] = [];
  const mock = scriptedFetch([
    Response.json(
      { error: { message: "rate limited", type: "rate_limit_error", code: "rate_limit_exceeded" } },
      { status: 429 },
    ),
    unifiedError(503, "temporarily unavailable", "api_error", "unavailable"),
    bare(record({ taskId: "sr_no_amp", state: "succeeded", settled: true })),
  ]);
  const client = clientWith(mock.fetch, {
    maxRetries: 2,
    now: () => clock,
    random: () => 0.5,
    sleep: (ms) => {
      delays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  });
  const task = await client.waitForTask("sr_no_amp", { timeoutMs: 120_000 });
  assert.equal(task.state, "succeeded");
  // Exactly 3 calls total: 1 for 429, 1 for 503, 1 for final 200 (never 3x nested retries!).
  assert.equal(mock.calls.length, 3);
  assert.equal(delays.length, 2);
});

void test("waitForTask honors Retry-After (seconds and HTTP-date) with +0..25% positive jitter and never drops past 60s", async () => {
  let clock = Date.parse("2026-12-26T10:00:00Z");
  const delays: number[] = [];
  const httpDate = new Date(clock + 150_000 + 40_000).toUTCString(); // 40s after first 150s sleep
  const mock = scriptedFetch([
    Response.json(
      { error: { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" } },
      { status: 429, headers: { "Retry-After": "120" } },
    ),
    Response.json(
      { error: { message: "unavailable", type: "api_error", code: "unavailable" } },
      { status: 503, headers: { "Retry-After": httpDate } },
    ),
    bare(record({ taskId: "sr_ra", state: "succeeded", settled: true })),
  ]);
  const client = clientWith(mock.fetch, {
    maxRetries: 2,
    now: () => clock,
    random: () => 1, // +25% positive jitter
    sleep: (ms) => {
      delays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  });
  const task = await client.waitForTask("sr_ra", { timeoutMs: 600_000 });
  assert.equal(task.state, "succeeded");
  assert.equal(mock.calls.length, 3);
  // 120s * 1.25 = 150000ms (never discarded or hammered at 5s!); 40s * 1.25 = 50000ms.
  assert.deepEqual(delays, [150_000, 50_000]);

  // Never exceeds caller timeoutMs even when Retry-After is much larger.
  let t2 = 0;
  const clampedDelays: number[] = [];
  const capped = scriptedFetch([
    Response.json(
      { error: { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" } },
      { status: 429, headers: { "Retry-After": "120" } },
    ),
  ]);
  await assert.rejects(
    clientWith(capped.fetch, {
      maxRetries: 2,
      now: () => t2,
      random: () => 1,
      sleep: (ms) => {
        clampedDelays.push(ms);
        t2 += ms;
        return Promise.resolve();
      },
    }).waitForTask("sr_ra_cap", { timeoutMs: 10_000 }),
    SparkRayWaitTimeoutError,
  );
  assert.equal(capped.calls.length, 1);
  assert.deepEqual(clampedDelays, [10_000]);
});

void test("waitForTask strictly honors caller intervalMs and maxIntervalMs", async () => {
  let clock = 0;
  const fixedDelays: number[] = [];
  const fixedMock = scriptedFetch([
    bare(record({ taskId: "sr_fixed", state: "running" })),
    bare(record({ taskId: "sr_fixed", state: "running" })),
    bare(record({ taskId: "sr_fixed", state: "succeeded", settled: true })),
  ]);
  await clientWith(fixedMock.fetch, {
    now: () => clock,
    random: () => 1,
    sleep: (ms) => {
      fixedDelays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_fixed", { intervalMs: 750, timeoutMs: 30_000 });
  assert.deepEqual(fixedDelays, [750, 750]);

  let t2 = 0;
  const customProgressive: number[] = [];
  const progMock = scriptedFetch([
    ...Array.from({ length: 4 }, () => bare(record({ taskId: "sr_prog", state: "running" }))),
    bare(record({ taskId: "sr_prog", state: "succeeded", settled: true })),
  ]);
  await clientWith(progMock.fetch, {
    now: () => t2,
    random: () => 0.5,
    sleep: (ms) => {
      customProgressive.push(ms);
      t2 += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_prog", { intervalMs: 1000, maxIntervalMs: 3000, timeoutMs: 60_000 });
  assert.deepEqual(customProgressive, [1000, 1500, 2250, 3000]);
  await assert.rejects(
    clientWith(scriptedFetch([]).fetch).waitForTask("sr_bad", { intervalMs: 2000, maxIntervalMs: 1000 }),
    TypeError,
  );
});

void test("waitForTask honors X-SparkRay-Poll-After-Ms header clamped to 500ms..30s with jitter", async () => {
  let clock = 0;
  const delays: number[] = [];
  const mock = scriptedFetch([
    bare(record({ taskId: "sr_hint", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "100" }),
    bare(record({ taskId: "sr_hint", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "8000" }),
    bare(record({ taskId: "sr_hint", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "99999" }),
    bare(record({ taskId: "sr_hint", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "invalid" }),
    bare(record({ taskId: "sr_hint", state: "succeeded", settled: true })),
  ]);
  await clientWith(mock.fetch, {
    now: () => clock,
    random: () => 1, // +15% jitter on hint; +25% on fallback
    sleep: (ms) => {
      delays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_hint", { timeoutMs: 300_000 });
  // 100 -> clamped 500 * 1.15 = 575; 8000 * 1.15 = 9200; 99999 -> clamped 30000 * 1.15 = 34500;
  // invalid falls back to progressive attempt 3 (6750 * 1.25 = 8438).
  assert.deepEqual(delays, [575, 9200, 34500, 8438]);
});

void test("explicit caller intervalMs / maxIntervalMs ignores X-SparkRay-Poll-After-Ms while still obeying Retry-After", async () => {
  let clock = 0;
  const fixedDelays: number[] = [];
  const fixedMock = scriptedFetch([
    bare(record({ taskId: "sr_explicit", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "12000" }),
    Response.json(
      { error: { message: "slow down", type: "rate_limit_error", code: "rate_limit_exceeded" } },
      { status: 429, headers: { "Retry-After": "5" } },
    ),
    bare(record({ taskId: "sr_explicit", state: "succeeded", settled: true })),
  ]);
  await clientWith(fixedMock.fetch, {
    now: () => clock,
    random: () => 1,
    sleep: (ms) => {
      fixedDelays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_explicit", { intervalMs: 750, timeoutMs: 60_000 });
  // Poll 1 ignores 12000ms server hint (stays 750ms); poll 2 obeys 429 Retry-After: 5 (+25% = 6250ms).
  assert.deepEqual(fixedDelays, [750, 6250]);

  let t2 = 0;
  const maxOnlyDelays: number[] = [];
  const maxOnlyMock = scriptedFetch([
    bare(record({ taskId: "sr_maxonly", state: "running" }), 200, { "X-SparkRay-Poll-After-Ms": "15000" }),
    bare(record({ taskId: "sr_maxonly", state: "succeeded", settled: true })),
  ]);
  await clientWith(maxOnlyMock.fetch, {
    now: () => t2,
    random: () => 0.5,
    sleep: (ms) => {
      maxOnlyDelays.push(ms);
      t2 += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_maxonly", { maxIntervalMs: 4000, timeoutMs: 60_000 });
  assert.deepEqual(maxOnlyDelays, [2000]);
});

void test("non-JSON HTML 429/503 gateway errors preserve retryAfterSeconds and are honored in waitForTask", async () => {
  let clock = 0;
  const delays: number[] = [];
  const mock = scriptedFetch([
    new Response("<html>503 Service Unavailable</html>", {
      status: 503,
      headers: { "content-type": "text/html", "Retry-After": "30" },
    }),
    bare(record({ taskId: "sr_html503", state: "succeeded", settled: true })),
  ]);
  const task = await clientWith(mock.fetch, {
    maxRetries: 2,
    now: () => clock,
    random: () => 1, // +25% positive jitter
    sleep: (ms) => {
      delays.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  }).waitForTask("sr_html503", { timeoutMs: 120_000 });
  assert.equal(task.state, "succeeded");
  assert.equal(mock.calls.length, 2);
  assert.deepEqual(delays, [37_500]);

  const direct = scriptedFetch([
    new Response("<html>429 Too Many Requests</html>", {
      status: 429,
      headers: { "content-type": "text/html", "Retry-After": "12" },
    }),
  ]);
  await assert.rejects(clientWith(direct.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 12);
    return true;
  });
});

void test("the overall wait deadline interrupts a stalled HTTP body while preserving the task identity", async () => {
  let canceled = false;
  const controller = new AbortController();
  const client = clientWith(
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            cancel() {
              canceled = true;
            },
          }),
        ),
      ),
    { timeoutMs: 30_000 },
  );
  await assert.rejects(
    client.waitForTask("sr_stalled", { timeoutMs: 25, signal: controller.signal }),
    { name: "SparkRayWaitTimeoutError", taskId: "sr_stalled", timeoutMs: 25 },
  );
  assert.equal(canceled, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

void test(
  "a stalled acceptance or status callback still times out, preserving the task identity and never resubmitting",
  { timeout: 1000 },
  async () => {
    for (const stage of ["accepted", "update"] as const) {
      const mock = scriptedFetch([
        envelope(quoteBody()),
        accepted("sr_callback"),
        bare(record({ taskId: "sr_callback", state: "running" })),
      ]);
      const controller = new AbortController();
      let rejectCallback!: (error: Error) => void;
      const blocked = new Promise<void>((_resolve, reject) => {
        rejectCallback = reject;
      });
      await assert.rejects(
        clientWith(mock.fetch).run(
          { model: "model", input: {} },
          {
            timeoutMs: 25,
            signal: controller.signal,
            ...(stage === "accepted" ? { onAccepted: () => blocked } : { onUpdate: () => blocked }),
          },
        ),
        { name: "SparkRayWaitTimeoutError", taskId: "sr_callback" },
      );
      assert.equal(mock.calls.filter((call) => call.url.endsWith("/v1/tasks")).length, 1);
      assert.equal(mock.calls.length, stage === "accepted" ? 2 : 3);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      rejectCallback(new Error("the callback failed after the deadline"));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  },
);

void test(
  "waiting on a status callback can be cancelled, stopping only the local wait",
  { timeout: 1000 },
  async () => {
    const mock = scriptedFetch([bare(record({ taskId: "sr_callback_abort", state: "running" }))]);
    const controller = new AbortController();
    const reason = new Error("caller canceled");
    await assert.rejects(
      clientWith(mock.fetch).waitForTask("sr_callback_abort", {
        signal: controller.signal,
        onUpdate: () => {
          controller.abort(reason);
          return new Promise<void>(() => {});
        },
      }),
      (error) => error === reason,
    );
    assert.equal(mock.calls.length, 1);
    assert.ok(mock.calls[0]?.url.endsWith("/v1/tasks/sr_callback_abort"));
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  },
);

void test("an asynchronous observability failure raises no unhandled rejection and never retries an accepted task", async () => {
  const mock = scriptedFetch([accepted("sr_observer")]);
  const result = await clientWith(mock.fetch, {
    onResponse: () => Promise.reject(new Error("async logger unavailable")),
  }).createTask({ model: "model", input: {} }, { idempotencyKey: "observer-once" });
  assert.equal(result.taskId, "sr_observer");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(mock.calls.length, 1);
});

void test("an ordinary sleep between network retries cleans up its cancellation listener", async () => {
  const controller = new AbortController();
  const mock = scriptedFetch([
    new Response("busy", { status: 503 }),
    new Response("busy", { status: 503 }),
    envelope({ balance: "1.00", available: "1.00", held: "0", currency: "USD" }),
  ]);
  const client = clientWith(mock.fetch, { maxRetries: 2, retryBaseDelayMs: 1, random: () => 0 });
  await client.getBalance({ signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

void test("usage queries keep USD as strings, and response observability neither exposes the body nor can break a successful result", async () => {
  const usage = {
    from: "2026-09-01",
    to: "2026-09-02",
    timeZone: "UTC",
    totalCalls: 1,
    totalSpend: "0.000000001",
    pendingCalls: 0,
    heldUsd: "0",
    days: [],
    models: [],
    origins: [],
    keys: [],
  };
  const mock = scriptedFetch([envelope(usage)]);
  let metadata: unknown;
  const client = clientWith(mock.fetch, {
    onResponse: (value) => {
      metadata = value;
      throw new Error("logger unavailable");
    },
  });
  const result = await client.getUsage({ from: usage.from, to: usage.to, origin: "api" });
  assert.equal(result.totalSpend, "0.000000001");
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/usage?from=2026-09-01&to=2026-09-02&origin=api");
  assert.deepEqual(metadata, {
    method: "GET",
    path: "/api/v1/usage?from=2026-09-01&to=2026-09-02&origin=api",
    status: 200,
    requestId: "req_test",
  });
});

void test("quoteTask sends only model and input and returns the real quote fields", async () => {
  const quote = quoteBody({ amountUsd: "0.000000123", amount: "0.000000123", quantity: "1.5", unit: "second" });
  const mock = scriptedFetch([envelope(quote)]);
  const received = await clientWith(mock.fetch).quoteTask({
    model: "example/model/edit",
    input: { prompt: "offline", duration_seconds: 1.5 },
  });
  assert.deepEqual(received, quote);
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/jobs/quote");
  assert.deepEqual(bodyOf(mock.calls[0]), {
    model: "example/model/edit",
    input: { prompt: "offline", duration_seconds: 1.5 },
  });
  for (const stale of ["quoteId", "estimatedCost", "maxCharge", "expiresAt"]) {
    assert.equal(stale in received, false, stale);
  }
});

void test("a 503 from the quote endpoint is a pricing-unavailable error", async () => {
  const mock = scriptedFetch([Response.json({ code: 503, msg: "unavailable", request_id: "req_q" }, { status: 503 })]);
  await assert.rejects(clientWith(mock.fetch).quoteTask({ model: "m" }), SparkRayPricingUnavailableError);
});

void test("getTask returns the record with its output; collectOutputFiles reads it without assuming a shape", async () => {
  const asset = {
    key: "tasks/fixture/result.png",
    url: "https://media.example.com/result.png?signature=fixture",
    expiresAt: "2026-09-06T00:20:00Z",
    mime: "image/png",
    width: 1024,
    height: 1024,
  };
  const mock = scriptedFetch([bare(record({ taskId: "sr_media", state: "succeeded", settled: true, output: { assets: [asset] } }))]);
  const task = await clientWith(mock.fetch).getTask("sr_media");
  assert.deepEqual(collectOutputFiles(task.output), [asset]);
  assert.deepEqual(collectOutputFiles({ images: ["https://media.example.com/a.png"] }), [
    { url: "https://media.example.com/a.png" },
  ]);
  assert.deepEqual(collectOutputFiles({ resultUrls: ["https://media.example.com/b.mp4"] }), [
    { url: "https://media.example.com/b.mp4" },
  ]);
  assert.deepEqual(collectOutputFiles(undefined), []);
  assert.equal(mock.calls.length, 1);
});

void test("listTasks reads /v1/tasks, normalizes the page and sends every filter", async () => {
  const row = record({ taskId: "sr_1", state: "succeeded", cost: "0.000000001", settled: true });
  const mock = scriptedFetch([
    bare({ object: "list", data: [row], has_more: true, next_cursor: "opaque+/= cursor" }),
    bare({ object: "list", data: [], has_more: false, next_cursor: "" }),
  ]);
  const client = clientWith(mock.fetch);
  assert.deepEqual(await client.listTasks(), { items: [row], hasMore: true, nextCursor: "opaque+/= cursor" });
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/v1/tasks");
  assert.deepEqual(
    await client.listTasks({
      from: "2026-09-01",
      to: "2026-09-07",
      state: ["succeeded", "failed"],
      model: ["example/a", "example/b"],
      limit: 100,
      cursor: "opaque+/= cursor",
      q: "req_1",
    }),
    { items: [], hasMore: false },
  );
  const params = new URL(mock.calls[1]!.url).searchParams;
  assert.equal(params.get("state"), "succeeded,failed");
  assert.deepEqual(params.getAll("model"), ["example/a", "example/b"]);
  assert.equal(params.get("limit"), "100");
  assert.equal(params.get("cursor"), "opaque+/= cursor");
  assert.equal(params.get("from"), "2026-09-01");
  assert.equal(params.get("to"), "2026-09-07");
  assert.equal(params.get("q"), "req_1");
  await assert.rejects(client.listTasks({ limit: 101 }), TypeError);
});

void test("listAllTasks follows next_cursor and refuses a repeated cursor", async () => {
  const mock = scriptedFetch([
    bare({ object: "list", data: [record({ taskId: "sr_a" })], has_more: true, next_cursor: "c1" }),
    bare({ object: "list", data: [record({ taskId: "sr_b" })], has_more: true, next_cursor: "c2" }),
    bare({ object: "list", data: [record({ taskId: "sr_c" })], has_more: false, next_cursor: "" }),
  ]);
  const seen: string[] = [];
  for await (const task of clientWith(mock.fetch).listAllTasks({ limit: 1 })) seen.push(task.taskId);
  assert.deepEqual(seen, ["sr_a", "sr_b", "sr_c"]);
  assert.equal(new URL(mock.calls[2]!.url).searchParams.get("cursor"), "c2");

  const loop = scriptedFetch([
    bare({ object: "list", data: [], has_more: true, next_cursor: "same" }),
    bare({ object: "list", data: [], has_more: true, next_cursor: "same" }),
  ]);
  await assert.rejects(async () => {
    for await (const _task of clientWith(loop.fetch).listAllTasks()) {
      /* drain */
    }
  }, TypeError);
});

void test("purgeTask is DELETE /v1/tasks/{id}/content, idempotent and retried without an idempotency key", async () => {
  const purged = {
    taskId: "sr_purge",
    contentState: "purged",
    contentRemovedBy: "user",
    purgedAt: "2026-09-13T10:00:00Z",
    billingRetained: true,
    mediaDeletionPending: false,
  };
  const mock = scriptedFetch([
    unifiedError(503, "temporarily unavailable", "invalid_request_error", "purge_failed"),
    bare(purged),
    bare(purged),
  ]);
  const client = clientWith(mock.fetch, { maxRetries: 2, ...noSleep });
  const first = await client.purgeTask("sr_purge");
  const second = await client.purgeTask("sr_purge");
  assert.deepEqual(first, purged);
  assert.deepEqual(second, first);
  assert.equal(mock.calls.length, 3);
  for (const call of mock.calls) {
    assert.equal(call.url, "http://127.0.0.1:4010/v1/tasks/sr_purge/content");
    assert.equal(call.init?.method, "DELETE");
    assert.equal(call.init?.body, undefined);
    assert.equal(headerOf(call, "idempotency-key"), null);
  }
  const busy = scriptedFetch([unifiedError(409, "task is not settled", "invalid_request_error", "purge_failed")]);
  await assert.rejects(clientWith(busy.fetch, { maxRetries: 2 }).purgeTask("sr_running"), SparkRayConflictError);
  assert.equal(busy.calls.length, 1);
});

void test("retryTask creates a new task through /api/v1/jobs/retry with a key of at most 200 characters", async () => {
  const mock = scriptedFetch([
    envelope({ taskId: "sr_new", sourceTaskId: "sr_old", state: "queued", estimatedCost: "0.050000000" }),
  ]);
  const client = clientWith(mock.fetch);
  const task = await client.retryTask("sr_old", { expectedCost: "0.05", idempotencyKey: "retry-1" });
  assert.equal(task.taskId, "sr_new");
  assert.equal(task.sourceTaskId, "sr_old");
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/jobs/retry");
  assert.deepEqual(bodyOf(mock.calls[0]), { taskId: "sr_old", expectedCost: "0.05" });
  assert.equal(headerOf(mock.calls[0], "idempotency-key"), "retry-1");
  await assert.rejects(client.retryTask("sr_old", { idempotencyKey: "k".repeat(201) }), TypeError);
  await assert.rejects(client.retryTask("sr_old", { expectedCost: "0" }), TypeError);
  assert.equal(mock.calls.length, 1);
});

void test("a job-surface create that is being verified is accepted, not failed", async () => {
  const created = normalizeCreatedTask(
    { taskId: "sr_verify", state: "queued", estimatedCost: "0.05", pendingVerification: true },
    { idempotencyKey: "k" },
  );
  assert.equal(created.pendingVerification, true);
  assert.equal(created.taskId, "sr_verify");
});

void test("a task record carries contentState and retention, telling expiry from a deliberate purge", async () => {
  const purged = record({
    taskId: "sr_state",
    state: "succeeded",
    settled: true,
    contentState: "purged",
    purgedAt: "2026-09-13T10:00:00Z",
    contentRemovedBy: "user",
  });
  const expired = record({ taskId: "sr_expired", state: "succeeded", settled: true, contentState: "expired" });
  const mock = scriptedFetch([bare(purged), bare(expired)]);
  const client = clientWith(mock.fetch);
  const task = await client.getTask("sr_state");
  assert.equal(task.contentState, "purged");
  assert.equal(task.contentRemovedBy, "user");
  assert.equal(task.purgedAt, "2026-09-13T10:00:00Z");
  assert.equal(task.retention?.source, "platform");
  assert.equal((await client.getTask("sr_expired")).contentState, "expired");
});

void test("a success body that is not a task is refused rather than guessed at", async () => {
  const mock = scriptedFetch([bare({ unexpected: true })]);
  await assert.rejects(clientWith(mock.fetch).getTask("sr_x"), /malformed task record/);
});

void test("the deadline still applies and cancels the read when the body never ends", async () => {
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      canceled = true;
    },
  });
  const client = clientWith(() => Promise.resolve(new Response(body)), { timeoutMs: 25 });
  await assert.rejects(client.getBalance(), { name: "SparkRayTimeoutError" });
  assert.equal(canceled, true);
});

void test("the caller can still cancel reading the body after the headers have arrived", async () => {
  const controller = new AbortController();
  const reason = new Error("caller canceled");
  let canceled = false;
  const client = clientWith(() =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => {
            canceled = true;
          },
        }),
      ),
    ),
  );
  const request = client.getBalance({ signal: controller.signal });
  setTimeout(() => controller.abort(reason), 10);
  await assert.rejects(request, (error) => error === reason);
  assert.equal(canceled, true);
});

void test("an oversized body of undeclared length is stopped while reading rather than checked after it all arrives", async () => {
  let chunks = 0;
  let canceled = false;
  const client = clientWith(() =>
    Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            chunks += 1;
            controller.enqueue(new Uint8Array(64 * 1024));
            if (chunks === 1000) controller.close();
          },
          cancel() {
            canceled = true;
          },
        }),
      ),
    ),
  );
  await assert.rejects(client.getBalance(), /exceeded 4194304 bytes/);
  assert.equal(canceled, true);
  assert.ok(
    chunks <= 66,
    `only the block that crosses the limit and the stream prefetch are allowed; ${chunks} blocks were read`,
  );
});

void test("health and readiness probes do not require an API key", async () => {
  const mock = scriptedFetch([
    new Response("ok", { status: 200 }),
    new Response("ready", { status: 200 }),
  ]);
  const client = new SparkRayClient({
    apiBaseUrl: "http://127.0.0.1:4010/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4010",
    fetch: mock.fetch,
    maxRetries: 0,
    now: () => Date.parse("2026-08-31T00:00:00.000Z"),
  });

  const status = await client.getStatus();

  assert.equal(status.operational, true);
  assert.equal(status.checkedAt, "2026-08-31T00:00:00.000Z");
  assert.deepEqual(
    mock.calls.map((call) => call.url),
    ["http://127.0.0.1:4010/healthz", "http://127.0.0.1:4010/readyz"],
  );
  assert.equal(new Headers(mock.calls[0]?.init?.headers).has("authorization"), false);
});

void test("an absent /readyz (404) means not applicable to this deployment, not unready", async () => {
  const mock = scriptedFetch([
    new Response('{"status":"ok"}', { status: 200 }),
    new Response("404 page not found", { status: 404 }),
  ]);
  const client = new SparkRayClient({
    apiBaseUrl: "http://127.0.0.1:4010/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4010",
    fetch: mock.fetch,
    maxRetries: 0,
  });

  const status = await client.getStatus();

  // The public-facing process does not register /readyz by design, so it is always a 404 on the
  // production domain; reading that as "unready" would make operational permanently false.
  assert.equal(status.operational, true);
  assert.equal(status.readiness.ok, false);
  assert.equal(status.readiness.status, 404);
});

void test("genuine unreadiness (503) is still judged unusable", async () => {
  const mock = scriptedFetch([
    new Response('{"status":"ok"}', { status: 200 }),
    new Response("not ready", { status: 503 }),
  ]);
  const client = new SparkRayClient({
    apiBaseUrl: "http://127.0.0.1:4010/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4010",
    fetch: mock.fetch,
    maxRetries: 0,
  });

  assert.equal((await client.getStatus()).operational, false);
});

void test("when /healthz itself fails the service is unusable whatever /readyz says", async () => {
  const mock = scriptedFetch([
    new Response("down", { status: 502 }),
    new Response("404 page not found", { status: 404 }),
  ]);
  const client = new SparkRayClient({
    apiBaseUrl: "http://127.0.0.1:4010/api/v1",
    serviceBaseUrl: "http://127.0.0.1:4010",
    fetch: mock.fetch,
    maxRetries: 0,
  });

  assert.equal((await client.getStatus()).operational, false);
});

void test("direct upload never forwards the SparkRay API key to presigned storage", async () => {
  const mock = scriptedFetch([
    envelope({
      fileId: "file_1",
      key: "sparkray://pending/file_1",
      uploadUrl: "https://storage.example/upload/file_1",
      method: "PUT",
      headers: { "Content-Type": "image/png", "X-Upload-Token": "upload_only" },
      expiresAt: "2026-08-31T00:10:00Z",
      maxBytes: 10_485_760,
    }),
    (call) => {
      const headers = new Headers(call.init?.headers);
      assert.equal(call.url, "https://storage.example/upload/file_1");
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.get("x-upload-token"), "upload_only");
      return new Response(null, { status: 204 });
    },
    envelope({
      fileId: "file_1",
      status: "ready",
      bytes: 4,
      contentType: "image/png",
      sha256: "abcd",
      uri: "sparkray://files/file_1",
      expiresAt: "2026-09-01T00:00:00Z",
    }),
  ]);
  const client = clientWith(mock.fetch);

  const uploaded = await client.uploadBytes(Uint8Array.from([1, 2, 3, 4]), {
    contentType: "image/png",
  });

  assert.equal(uploaded.uri, "sparkray://files/file_1");
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4010/api/v1/common/upload-url");
  assert.equal(mock.calls[2]?.url, "http://127.0.0.1:4010/api/v1/files/file_1/commit");
});

void test("presigned upload HTTP failures are distinct from API-envelope failures", async () => {
  const mock = scriptedFetch([
    envelope({
      fileId: "file_1",
      key: "sparkray://pending/file_1",
      uploadUrl: "https://storage.example/upload/file_1",
      method: "PUT",
      headers: {},
      expiresAt: "2026-08-31T00:10:00Z",
      maxBytes: 10,
    }),
    new Response("forbidden", { status: 403 }),
  ]);

  await assert.rejects(
    clientWith(mock.fetch).uploadBytes(Uint8Array.from([1]), { contentType: "image/png" }),
    (error: unknown) => error instanceof SparkRayUploadError && error.status === 403,
  );
});

void test("when the type cannot be inferred, the error lists every extension in the mapping and no request goes out", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-sdk-infer-"));
  try {
    const filePath = join(directory, "clip.mov");
    await writeFile(filePath, "not really a movie");
    const mock = scriptedFetch([]);
    await assert.rejects(clientWith(mock.fetch).uploadFile(filePath), (error: unknown) => {
      assert.ok(error instanceof TypeError);
      // The audio and video extensions have to appear: the message used to list images only, and
      // readers concluded the platform takes no video.
      const expected = ["jpg", "png", "gif", "mp4", "webm", "mp3", "wav", "pdf", "docx", "md"];
      for (const extension of expected) {
        assert.match(error.message, new RegExp(`\\b${extension}\\b`), extension);
      }
      return true;
    });
    assert.equal(mock.calls.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("a reference document uploads with its type inferred from the extension", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-sdk-document-"));
  try {
    const cases = [
      ["brief.pdf", "application/pdf"],
      ["Deck.PPTX", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
      ["notes.md", "text/markdown"],
    ] as const;
    for (const [name, contentType] of cases) {
      const filePath = join(directory, name);
      await writeFile(filePath, "%PDF-1.7");
      const mock = scriptedFetch([
        (call) => {
          assert.deepEqual(JSON.parse(call.init?.body as string), { contentType, bytes: 8 });
          return envelope({
            fileId: "fil_doc",
            key: "sparkray://f/fil_doc",
            uploadUrl: "https://storage.example/upload/fil_doc",
            method: "PUT",
            headers: { "Content-Type": contentType },
            expiresAt: "2026-10-05T00:10:00Z",
            maxBytes: 94_371_840,
          });
        },
        new Response(null, { status: 204 }),
        envelope({
          fileId: "fil_doc",
          status: "ready",
          bytes: 8,
          contentType,
          sha256: "a".repeat(64),
          uri: "sparkray://f/fil_doc",
          expiresAt: "2026-10-06T00:00:00Z",
        }),
      ]);
      const uploaded = await clientWith(mock.fetch).uploadFile(filePath);
      assert.equal(uploaded.contentType, contentType, name);
      assert.equal(uploaded.uri, "sparkray://f/fil_doc");
      assert.equal(mock.calls.length, 3);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("non-loopback HTTP base URLs are rejected", () => {
  assert.throws(
    () => new SparkRayClient({ apiBaseUrl: "http://api.example.test/api/v1" }),
    /must use HTTPS/,
  );
});

void test("upload enforces the ticket maximum before sending storage bytes", async () => {
  const mock = scriptedFetch([
    envelope({
      fileId: "file_small",
      uploadUrl: "https://storage.example/upload",
      method: "PUT",
      headers: {},
      maxBytes: 2,
    }),
  ]);
  await assert.rejects(
    clientWith(mock.fetch).uploadBytes(new Uint8Array(3), { contentType: "video/mp4" }),
    SparkRayUploadError,
  );
  assert.equal(mock.calls.length, 1);
});

const CLOUDFLARE_BLOCK_PAGE =
  '<!DOCTYPE html><html lang="en-US"><head><title>Attention Required! | Cloudflare</title>' +
  "</head><body><h1>Sorry, you have been blocked</h1></body></html>";

void test("a 403 carrying an edge block page says the request never reached the API", async () => {
  const mock = scriptedFetch([
    new Response(CLOUDFLARE_BLOCK_PAGE, {
      status: 403,
      headers: { "content-type": "text/html" },
    }),
  ]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.equal(error.status, 403);
    // What answered has to survive into the error: the page's own title is the identifying line.
    // The regions sentence leads: it is the only part the reader can act on.
    assert.match(
      error.message,
      /^Refused before reaching SparkRay \(HTTP 403\)\. The service is not offered in every region: https:\/\/sparkray\.ai\/legal\/terms\./,
    );
    assert.match(error.message, /proxy, gateway or CDN edge answered instead/);
    // What answered still has to survive into the error, after the part that matters.
    assert.match(error.message, /Attention Required! \| Cloudflare"\.$/);
    assert.ok(error.responseBody?.includes("you have been blocked"));
    return true;
  });
});

void test("a short non-JSON body is quoted verbatim rather than described", async () => {
  const mock = scriptedFetch([new Response("error code: 1010", { status: 403 })]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.match(error.message, /answered instead - the body was "error code: 1010"\.$/);
    return true;
  });
});

void test("an empty body is reported as empty and retains nothing", async () => {
  const mock = scriptedFetch([new Response("", { status: 502 })]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.match(error.message, /the body was empty\./);
    assert.equal(error.responseBody, undefined);
    // Only 403 is an edge refusal; a 502 must not send the reader to the regions page.
    assert.doesNotMatch(error.message, /legal\/terms/);
    return true;
  });
});

/* The counter-example. Without it the assertions above would still pass if the new wording were
   glued onto every failure, and the platform's own errors - which do reach the origin and do
   carry a request id - would start blaming a proxy that was never involved. */
void test("a genuine API error envelope keeps its own message and blames no intermediary", async () => {
  const mock = scriptedFetch([
    Response.json(
      { code: 401, msg: "Credentials are invalid or expired", request_id: "req_real" },
      { status: 401 },
    ),
  ]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.equal(error.message, "Credentials are invalid or expired");
    assert.equal(error.requestId, "req_real");
    assert.equal(error.responseBody, undefined);
    assert.doesNotMatch(error.message, /proxy, gateway or CDN edge/);
    return true;
  });
});

/* Captured verbatim from files.sparkray.ai on 2026-09-21 by sending the Accept header this client
   always sends. Cloudflare answers its own block pages in JSON when asked to, which is why a
   check for "does it parse" is not a check for "did the API write it". */
const CLOUDFLARE_JSON_BLOCK = JSON.stringify({
  type: "https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/",
  title: "Error 1010: Access denied",
  status: 403,
  detail: "The site owner has blocked access based on your browser's signature.",
  error_code: 1010,
  ray_id: "a3e29537e88ef51a",
  zone: "files.sparkray.ai",
  cloudflare_error: true,
});

void test("an edge block that parses as JSON is still reported as not ours", async () => {
  const mock = scriptedFetch([
    new Response(CLOUDFLARE_JSON_BLOCK, {
      status: 403,
      headers: { "content-type": "application/json" },
    }),
  ]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.equal(error.status, 403);
    // The generic fallback is exactly the dead end this exists to prevent.
    // The generic fallback is exactly the dead end this exists to prevent.
    assert.doesNotMatch(error.message, /request failed with HTTP/);
    assert.match(error.message, /^Refused before reaching SparkRay \(HTTP 403\)\./);
    // The intermediary's own words, not a dump of its JSON, and no doubled full stop.
    assert.match(
      error.message,
      /instead - the body said "Error 1010: Access denied - The site owner has blocked access based on your browser's signature\."$/,
    );
    return true;
  });
});

void test("a platform envelope missing only its code is still read as the platform's own words", async () => {
  const mock = scriptedFetch([
    Response.json(
      { msg: "Credentials are invalid or expired", request_id: "req_x" },
      { status: 401 },
    ),
  ]);

  await assert.rejects(clientWith(mock.fetch).getBalance(), (error: unknown) => {
    assert.ok(error instanceof SparkRayApiError);
    assert.equal(error.message, "Credentials are invalid or expired");
    assert.doesNotMatch(error.message, /proxy, gateway or CDN edge/);
    return true;
  });
});

/* Node.js fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY=1, while curl in the same shell
   honors it. These pin the diagnosis the SDK adds when that mismatch is the likely story. */

const PROXY_ENV_NAMES = [
  "https_proxy",
  "HTTPS_PROXY",
  "http_proxy",
  "HTTP_PROXY",
  "NODE_USE_ENV_PROXY",
  "NODE_OPTIONS",
] as const;

/* Runs `body` with exactly the given proxy variables, whatever the shell running the tests has. */
async function withProxyEnv(
  values: Partial<Record<(typeof PROXY_ENV_NAMES)[number], string>>,
  body: () => Promise<void>,
): Promise<void> {
  const saved = new Map(PROXY_ENV_NAMES.map((name) => [name, process.env[name]]));
  for (const name of PROXY_ENV_NAMES) delete process.env[name];
  Object.assign(process.env, values);
  try {
    await body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/* The hint only applies to the runtime's own fetch, so these swap it rather than inject one. */
async function withPlatformFetch(
  implementation: typeof fetch,
  body: (client: SparkRayClient) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  try {
    await body(
      new SparkRayClient({
        apiKey: "sk_test_secret",
        apiBaseUrl: "http://127.0.0.1:4010/api/v1",
        serviceBaseUrl: "http://127.0.0.1:4010",
        maxRetries: 0,
      }),
    );
  } finally {
    globalThis.fetch = original;
  }
}

function edgeBlock(): Response {
  return new Response(CLOUDFLARE_BLOCK_PAGE, {
    status: 403,
    headers: { "content-type": "text/html" },
  });
}

void test("an edge 403 names a proxy variable that Node.js fetch ignored", async () => {
  await withProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:7890" }, async () => {
    await withPlatformFetch(scriptedFetch([edgeBlock()]).fetch, async (client) => {
      await assert.rejects(client.getBalance(), (error: unknown) => {
        assert.ok(error instanceof SparkRayApiError);
        // The refusal still leads; the proxy explains the route, it is not the headline.
        assert.match(error.message, /^Refused before reaching SparkRay \(HTTP 403\)\./);
        assert.match(
          error.message,
          /HTTPS_PROXY is set, but this request did not use it: Node\.js fetch ignores proxy variables unless NODE_USE_ENV_PROXY=1 is also set \(Node\.js 22\.21\+ or 24\+\)\.$/,
        );
        return true;
      });
    });
  });
});

void test("the lowercase proxy variable is the one named, as Node.js reads it first", async () => {
  await withProxyEnv(
    { https_proxy: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:7891" },
    async () => {
      await withPlatformFetch(scriptedFetch([edgeBlock()]).fetch, async (client) => {
        await assert.rejects(client.getBalance(), /https_proxy is set, but this request/);
      });
    },
  );
});

void test("a network failure through an ignored proxy says so", async () => {
  const refused: typeof fetch = () => Promise.reject(new TypeError("fetch failed"));
  await withProxyEnv({ HTTP_PROXY: "http://proxy.internal:3128" }, async () => {
    await withPlatformFetch(refused, async (client) => {
      await assert.rejects(client.getBalance(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "SparkRayTransportError");
        assert.match(error.message, /^network request failed\. HTTP_PROXY is set, but/);
        return true;
      });
    });
  });
});

/* Counter-examples: each is a situation where the sentence above would send the reader to fix
   something that is not broken. */

void test("no proxy hint once Node.js is told to use the proxy", async () => {
  for (const enabled of [
    { NODE_USE_ENV_PROXY: "1" },
    { NODE_OPTIONS: "--max-old-space-size=512 --use-env-proxy" },
  ]) {
    await withProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:7890", ...enabled }, async () => {
      await withPlatformFetch(scriptedFetch([edgeBlock()]).fetch, async (client) => {
        await assert.rejects(client.getBalance(), (error: unknown) => {
          assert.ok(error instanceof SparkRayApiError);
          assert.doesNotMatch(error.message, /NODE_USE_ENV_PROXY/);
          assert.match(error.message, /Attention Required! \| Cloudflare"\.$/);
          return true;
        });
      });
    });
  }
});

void test("no proxy hint for a caller-supplied fetch, which may route through a proxy itself", async () => {
  await withProxyEnv({ HTTPS_PROXY: "http://127.0.0.1:7890" }, async () => {
    await assert.rejects(
      clientWith(scriptedFetch([edgeBlock()]).fetch).getBalance(),
      (error: unknown) => {
        assert.ok(error instanceof SparkRayApiError);
        assert.doesNotMatch(error.message, /NODE_USE_ENV_PROXY/);
        return true;
      },
    );
  });
});

void test("no proxy hint for a proxy Node.js could not use, because the switch would stop it starting", async () => {
  for (const value of ["socks5://127.0.0.1:7890", "127.0.0.1:7890"]) {
    await withProxyEnv({ HTTPS_PROXY: value }, async () => {
      await withPlatformFetch(scriptedFetch([edgeBlock()]).fetch, async (client) => {
        await assert.rejects(client.getBalance(), (error: unknown) => {
          assert.ok(error instanceof SparkRayApiError);
          assert.doesNotMatch(error.message, /NODE_USE_ENV_PROXY/);
          return true;
        });
      });
    });
  }
});

void test("no proxy hint when no proxy is configured, or only as an empty string", async () => {
  for (const values of [{}, { HTTPS_PROXY: "", http_proxy: "" }]) {
    await withProxyEnv(values, async () => {
      await withPlatformFetch(scriptedFetch([edgeBlock()]).fetch, async (client) => {
        await assert.rejects(client.getBalance(), (error: unknown) => {
          assert.ok(error instanceof SparkRayApiError);
          assert.match(error.message, /Attention Required! \| Cloudflare"\.$/);
          return true;
        });
      });
    });
  }
});

void test("a presigned PUT that fails with 5xx restarts the whole ticket flow once, then gives up", async () => {
  const ticket = (id: string): Response =>
    envelope({
      fileId: id,
      key: `sparkray://f/${id}`,
      uploadUrl: `https://storage.example/upload/${id}`,
      method: "PUT",
      headers: {},
      expiresAt: "2026-12-01T00:10:00Z",
      maxBytes: 10,
    });
  const committed = envelope({
    fileId: "fil_b",
    status: "ready",
    bytes: 1,
    contentType: "image/png",
    sha256: "c".repeat(64),
    uri: "sparkray://f/fil_b",
    expiresAt: "2026-12-02T00:00:00Z",
  });
  const recovered = scriptedFetch([ticket("fil_a"), new Response("busy", { status: 503 }), ticket("fil_b"), new Response(null, { status: 200 }), committed]);
  const uploaded = await clientWith(recovered.fetch).uploadBytes(Uint8Array.from([1]), { contentType: "image/png" });
  assert.equal(uploaded.uri, "sparkray://f/fil_b");
  assert.deepEqual(
    recovered.calls.map((call) => call.url.replace("http://127.0.0.1:4010", "")),
    ["/api/v1/common/upload-url", "https://storage.example/upload/fil_a", "/api/v1/common/upload-url", "https://storage.example/upload/fil_b", "/api/v1/files/fil_b/commit"],
  );

  const failing = scriptedFetch([ticket("fil_c"), new Response("busy", { status: 503 }), ticket("fil_d"), new Response("busy", { status: 503 })]);
  await assert.rejects(
    clientWith(failing.fetch).uploadBytes(Uint8Array.from([1]), { contentType: "image/png" }),
    (error: unknown) => error instanceof SparkRayUploadError && error.status === 503,
  );
  assert.equal(failing.calls.length, 4);
});
