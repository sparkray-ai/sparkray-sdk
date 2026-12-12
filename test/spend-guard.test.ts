import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SparkRayBudgetExceededError,
  SparkRayClient,
  SparkRayPriceChangedError,
  SparkRayPricingUnavailableError,
  SparkRayQuoteUnusableError,
  SparkRaySpendDeclinedError,
  compareUsd,
  evaluateQuote,
  formatUsdNanos,
  isUsableQuote,
  normalizeMaxCost,
  parseUsdNanos,
} from "../src/index.js";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function scripted(responses: Array<Response | (() => Response)>): { calls: Call[]; fetch: typeof fetch } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (input, init) => {
      calls.push({ url: String(input), init });
      const next = responses.shift();
      assert.ok(next, `unexpected request to ${String(input)}`);
      return Promise.resolve(typeof next === "function" ? next() : next);
    },
  };
}

function client(fetchImplementation: typeof fetch, extra: ConstructorParameters<typeof SparkRayClient>[0] = {}): SparkRayClient {
  return new SparkRayClient({
    apiKey: "sk-sr-test_0000",
    apiBaseUrl: "http://127.0.0.1:4012",
    fetch: fetchImplementation,
    maxRetries: 0,
    sleep: () => Promise.resolve(),
    ...extra,
  });
}

function quote(fields: Record<string, unknown>): Response {
  return Response.json({
    code: 200,
    msg: "success",
    request_id: "req_quote",
    data: {
      serverTime: "2026-12-01T00:00:00Z",
      model: "example/model/edit",
      currency: "USD",
      unit: "image",
      quantity: "1",
      priceType: "estimate",
      ...fields,
    },
  });
}

function accepted(taskId: string): Response {
  return Response.json(
    { taskId, id: taskId, model: "example/model/edit", state: "queued", estimatedCost: "0.050000000", createdAt: "2026-12-01T00:00:00Z" },
    { status: 202 },
  );
}

const payload = { model: "example/model/edit", input: { prompt: "a lighthouse" } };

void test("money is parsed into integer nano-dollars, never floats", () => {
  assert.equal(parseUsdNanos("0.05"), 50_000_000n);
  assert.equal(parseUsdNanos("12"), 12_000_000_000n);
  assert.equal(parseUsdNanos("0.000000001"), 1n);
  assert.equal(parseUsdNanos("-1.5"), -1_500_000_000n);
  for (const bad of ["", "1e-7", "0.0000000001", "abc", "1.", ".5", null, undefined, Number.NaN, {}]) {
    assert.equal(parseUsdNanos(bad), undefined, String(bad));
  }
  assert.equal(formatUsdNanos(50_000_000n), "0.050000000");
  assert.equal(formatUsdNanos(-1n), "-0.000000001");
  // The float trap: 0.1 + 0.2 > 0.3 in binary floating point; not here.
  assert.equal(compareUsd(formatUsdNanos(parseUsdNanos("0.1")! + parseUsdNanos("0.2")!), "0.3"), 0);
  assert.equal(compareUsd("0.050000001", "0.05"), 1);
  assert.throws(() => compareUsd("x", "1"), TypeError);
});

void test("a usable quote passes with the exact quoted string and its worst case", () => {
  const check = evaluateQuote({ amountUsd: "0.050000000", amount: "0.050000000", currency: "USD" }, { maxCostUsd: "0.05" });
  assert.equal(check.amountUsd, "0.050000000");
  assert.equal(check.worstCaseUsd, "0.050000000");
  assert.equal(check.amountNanos, 50_000_000n);
  assert.equal(check.maxCostUsd, "0.050000000");

  const variable = evaluateQuote({ amountUsd: "0.05", maxAmountUsd: "0.20" });
  assert.equal(variable.amountUsd, "0.05");
  assert.equal(variable.worstCaseUsd, "0.20");
  assert.equal(variable.worstCaseNanos, 200_000_000n);
  assert.equal(evaluateQuote({ amount: "0.03" }).amountUsd, "0.03", "falls back to amount");
  assert.equal(evaluateQuote({ amountUsd: "0.05", maxAmountUsd: "nonsense" }).worstCaseUsd, "0.05");
});

void test("a quote without a usable amount fails closed and is never read as zero", () => {
  const cases: Array<[unknown, string]> = [
    [{}, "missing_amount"],
    [{ amountUsd: "" }, "missing_amount"],
    [{ amountUsd: null, amount: null }, "missing_amount"],
    [{ amountUsd: "abc" }, "malformed_amount"],
    [{ amountUsd: "1e-3" }, "malformed_amount"],
    [{ amountUsd: " 0.05" }, "malformed_amount"],
    [{ amountUsd: 0.05 }, "malformed_amount"],
    [{ amountUsd: "0" }, "non_positive_amount"],
    [{ amountUsd: "0.000000000" }, "non_positive_amount"],
    [{ amountUsd: "-0.05" }, "non_positive_amount"],
    [{ amountUsd: "0.05", currency: "EUR" }, "unsupported_currency"],
    [null, "invalid_response"],
    ["0.05", "invalid_response"],
  ];
  for (const [value, reason] of cases) {
    assert.throws(
      () => evaluateQuote(value),
      (error: unknown) => error instanceof SparkRayQuoteUnusableError && error.reason === reason,
      JSON.stringify(value),
    );
    assert.equal(isUsableQuote(value), false);
  }
  assert.equal(isUsableQuote({ amountUsd: "0.01" }), true);
});

void test("the worst case above the ceiling is refused, compared exactly", () => {
  assert.throws(
    () => evaluateQuote({ amountUsd: "0.05", maxAmountUsd: "0.100000001" }, { maxCostUsd: "0.1" }),
    (error: unknown) =>
      error instanceof SparkRayBudgetExceededError &&
      error.worstCaseUsd === "0.100000001" &&
      error.maxCostUsd === "0.100000000",
  );
  assert.equal(evaluateQuote({ amountUsd: "0.1" }, { maxCostUsd: 0.1 }).amountUsd, "0.1");
  for (const bad of ["0", "-1", "abc", "1e-3", Number.NaN, 0]) {
    assert.throws(() => normalizeMaxCost(bad), TypeError, String(bad));
  }
});

void test("createGuardedTask quotes, then creates with expectedCost set to the quoted amount", async () => {
  const mock = scripted([quote({ amountUsd: "0.050000000", amount: "0.050000000" }), accepted("sr_guarded")]);
  const result = await client(mock.fetch, { generateIdempotencyKey: () => "logical-create-1" }).createGuardedTask(payload, {
    maxCostUsd: "0.10",
  });
  assert.equal(result.task.taskId, "sr_guarded");
  assert.equal(result.check.amountUsd, "0.050000000");
  assert.equal(mock.calls[0]?.url, "http://127.0.0.1:4012/api/v1/jobs/quote");
  assert.deepEqual(JSON.parse(mock.calls[0]?.init?.body as string), payload);
  assert.equal(mock.calls[1]?.url, "http://127.0.0.1:4012/v1/tasks");
  assert.deepEqual(JSON.parse(mock.calls[1]?.init?.body as string), { ...payload, expectedCost: "0.050000000" });
  assert.equal(new Headers(mock.calls[1]?.init?.headers).get("idempotency-key"), "logical-create-1");
});

void test("an unusable quote, a missing amount or a zero amount creates nothing", async () => {
  for (const fields of [{}, { amountUsd: "", amount: "" }, { amountUsd: "0", amount: "0" }, { amountUsd: "free" }]) {
    const mock = scripted([quote(fields)]);
    await assert.rejects(client(mock.fetch).createGuardedTask(payload), SparkRayQuoteUnusableError);
    assert.equal(mock.calls.length, 1, "only the quote went out");
  }
});

void test("a worst case over maxCostUsd creates nothing", async () => {
  const mock = scripted([quote({ amountUsd: "0.05", amount: "0.05", maxAmountUsd: "0.50" })]);
  await assert.rejects(client(mock.fetch).run(payload, { maxCostUsd: "0.25" }), SparkRayBudgetExceededError);
  assert.equal(mock.calls.length, 1);
});

void test("pricing unavailable (503) blocks the spend, after the bounded quote retries", async () => {
  const unavailable = (): Response =>
    Response.json({ code: 503, msg: "pricing unavailable", request_id: "req_503" }, { status: 503 });
  const mock = scripted([unavailable, unavailable, unavailable]);
  await assert.rejects(client(mock.fetch, { maxRetries: 2 }).createGuardedTask(payload), SparkRayPricingUnavailableError);
  assert.equal(mock.calls.length, 3);
  assert.ok(mock.calls.every((call) => call.url.endsWith("/api/v1/jobs/quote")));
});

void test("a price change (409) raises and is never resubmitted at a higher price", async () => {
  const mock = scripted([
    quote({ amountUsd: "0.05", amount: "0.05" }),
    Response.json(
      { error: { message: "review the updated price", type: "api_error", code: "task_creation_failed", param: null } },
      { status: 409 },
    ),
  ]);
  await assert.rejects(client(mock.fetch, { maxRetries: 2 }).createGuardedTask(payload), (error: unknown) => {
    assert.ok(error instanceof SparkRayPriceChangedError);
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(mock.calls.length, 2, "no second quote, no second create");
});

void test("confirm must return literally true; anything else, or a throw, blocks the spend", async () => {
  for (const confirm of [() => false, () => "yes" as unknown as boolean, () => Promise.resolve(false), () => { throw new Error("no UI"); }]) {
    const mock = scripted([quote({ amountUsd: "0.05", amount: "0.05" })]);
    await assert.rejects(client(mock.fetch).createGuardedTask(payload, { confirm }), SparkRaySpendDeclinedError);
    assert.equal(mock.calls.length, 1);
  }
  let shown: string | undefined;
  const mock = scripted([quote({ amountUsd: "0.05", amount: "0.05" }), accepted("sr_ok")]);
  await client(mock.fetch).createGuardedTask(payload, {
    confirm: ({ check }) => {
      shown = check.worstCaseUsd;
      return true;
    },
  });
  assert.equal(shown, "0.05");
});

void test("a duplicate submit with the same idempotency key creates once", async () => {
  // The server answers a same-key replay with the ORIGINAL task; the SDK sends the same key and body.
  const original = accepted("sr_once");
  const replay = accepted("sr_once");
  const mock = scripted([quote({ amountUsd: "0.05", amount: "0.05" }), original, quote({ amountUsd: "0.05", amount: "0.05" }), replay]);
  const sdk = client(mock.fetch);
  const first = await sdk.createGuardedTask(payload, { idempotencyKey: "order-42" });
  const second = await sdk.createGuardedTask(payload, { idempotencyKey: "order-42" });
  assert.equal(first.task.taskId, second.task.taskId);
  const creates = mock.calls.filter((call) => call.url.endsWith("/v1/tasks"));
  assert.equal(creates.length, 2);
  assert.deepEqual(
    creates.map((call) => new Headers(call.init?.headers).get("idempotency-key")),
    ["order-42", "order-42"],
  );
  assert.equal(creates[0]?.init?.body, creates[1]?.init?.body);
});

void test("a lost create response is retried with the same key, so it cannot create twice", async () => {
  const mock = scripted([
    quote({ amountUsd: "0.05", amount: "0.05" }),
    () => {
      throw new TypeError("socket hang up");
    },
    accepted("sr_lost"),
  ]);
  const result = await client(mock.fetch, { maxRetries: 2, generateIdempotencyKey: () => "generated-once" }).createGuardedTask(payload);
  assert.equal(result.task.taskId, "sr_lost");
  const keys = mock.calls.slice(1).map((call) => new Headers(call.init?.headers).get("idempotency-key"));
  assert.deepEqual(keys, ["generated-once", "generated-once"]);
});
