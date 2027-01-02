import assert from "node:assert/strict";
import { test } from "node:test";

import {
  batchIdentity,
  batchRowKey,
  SparkRayClient,
  SparkRayError,
  SparkRayInsufficientBalanceError,
  SparkRayTaskFailedError,
  SparkRayTransportError,
  type BatchRow,
} from "../src/index.js";

const PRICE = 200_000_000n;
const prompts = (...list: string[]) => list.map((prompt) => ({ model: "example/model/edit", input: { prompt } }));

interface StoredTask {
  id: string;
  prompt: string;
  state: string;
  body: string;
}

/**
 * The server's rules that matter here: one task per idempotency key, a replay returns that task as
 * it is now, a different body under the same key is a conflict, and only success is charged.
 */
function server(maxRetries = 0) {
  const byKey = new Map<string, StoredTask>();
  const outcomes = new Map<string, string>();
  const refusals = new Map<string, () => Response>();
  /** Prompts whose create is saved as a failed task but answered with a 503. */
  const rejected = new Set<string>();
  const state = { held: new Set<string>(), onPoll: undefined as ((task: StoredTask) => void) | undefined };
  const transport: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/api/v1/jobs/quote")) return Response.json({ code: 200, data: { amountUsd: "0.20" } });
    if (init.method === "POST") {
      const key = new Headers(init.headers).get("idempotency-key")!;
      const body = init.body as string;
      const prompt = (JSON.parse(body) as { input: { prompt: string } }).input.prompt;
      let task = byKey.get(key);
      if (!task) {
        const refuse = refusals.get(prompt);
        if (refuse) return refuse();
        task = { id: `sr_${byKey.size + 1}`, prompt, state: "queued", body };
        byKey.set(key, task);
        if (rejected.has(prompt)) {
          task.state = "failed";
          return Response.json({ error: { message: "could not start the task" } }, { status: 503 });
        }
      } else if (task.body !== body) {
        return Response.json(
          { error: { message: "use a new idempotency key for a different request" } },
          { status: 409 },
        );
      }
      return Response.json({ taskId: task.id, state: task.state }, { status: 202 });
    }
    const task = [...byKey.values()].find((candidate) => url.endsWith(`/${candidate.id}`))!;
    state.onPoll?.(task);
    if (task.state === "queued" && !state.held.has(task.prompt)) task.state = outcomes.get(task.prompt) ?? "succeeded";
    return Response.json({ taskId: task.id, model: "m", state: task.state });
  };
  return {
    state,
    outcomes,
    refusals,
    rejected,
    keys: () => [...byKey.keys()],
    created: () => byKey.size,
    chargedUsd: () =>
      Number(BigInt([...byKey.values()].filter((task) => task.state === "succeeded").length) * PRICE) / 1e9,
    client: new SparkRayClient({
      apiKey: "sk-sr-test_0000",
      apiBaseUrl: "http://127.0.0.1:4015",
      fetch: transport,
      maxRetries,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
    }),
  };
}

async function failure(run: Promise<unknown>): Promise<Error & Partial<SparkRayError>> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  return assert.fail("expected the batch to fail");
}

const statuses = (error: { batchRows?: readonly BatchRow[] | undefined }) => error.batchRows!.map((row) => row.status);
const options = { maxTotalCostUsd: "2", concurrency: 2 };

void test("row keys never change: replays by existing users depend on these exact values", () => {
  const rows = [{ model: "a" }, { model: "b", input: { prompt: "snow", n: 2 } }, { model: "a" }];
  assert.equal(
    batchRowKey(batchIdentity(rows), 0),
    "batch-a868815c083d6ae1019482e596fb7d31d50677358e3c47f17bb2dd026f3fd9cd-0",
  );
  assert.equal(
    batchRowKey(batchIdentity(rows, "spring"), 2),
    "batch-d7ea01aee0460943a5cc5df45b7718b75c15a01f05fc30f5ee392ba057fe88e9-2",
  );
});

void test("one failed row does not stop the others, and the error reports every row", async () => {
  const api = server();
  api.outcomes.set("r2", "failed");
  const rows = prompts("r1", "r2", "r3", "r4", "r5", "r6");
  const error = await failure(api.client.runBatch(rows, options));
  assert.ok(error instanceof SparkRayTaskFailedError);
  assert.ok(error instanceof SparkRayError);
  assert.equal(error.batchRows!.find((row) => row.index === 1)!.taskId, error.taskId);
  assert.deepEqual(statuses(error), ["succeeded", "failed", "succeeded", "succeeded", "succeeded", "succeeded"]);
  assert.match(error.message, /Batch: 5 of 6 rows succeeded, 1 failed\./);
  for (const [index, row] of error.batchRows!.entries()) {
    assert.equal(row.index, index);
    assert.equal(row.task?.taskId, row.taskId, "finished results are kept");
    assert.equal(row.idempotencyKey, batchRowKey(batchIdentity(rows), index));
  }
  assert.equal(api.created(), 6);
  assert.equal(api.chargedUsd(), 1);
  assert.doesNotThrow(() => JSON.stringify(error), "the rows refer back to the error, so they are not serialized");
  assert.equal(Object.keys(error).includes("batchRows"), false);
});

void test("running the same batch again creates and charges nothing new; retryFailed redoes only the failed row", async () => {
  const api = server();
  api.outcomes.set("r2", "failed");
  const rows = prompts("r1", "r2", "r3");
  await failure(api.client.runBatch(rows, options));
  api.outcomes.clear();

  await failure(api.client.runBatch(rows, options));
  assert.equal(api.created(), 3, "off by default");
  assert.equal(api.chargedUsd(), 0.4);

  const accepted: number[] = [];
  const tasks = await api.client.runBatch(rows, {
    ...options,
    retryFailed: true,
    onAccepted: (_task, index) => void accepted.push(index),
  });
  assert.deepEqual(
    tasks.map((task) => task.state),
    ["succeeded", "succeeded", "succeeded"],
  );
  assert.equal(api.created(), 4);
  assert.ok(api.chargedUsd() > 0.59 && api.chargedUsd() < 0.61);
  assert.equal(api.keys().at(-1), `${batchRowKey(batchIdentity(rows), 1)}-r1`);
  assert.deepEqual(accepted.sort(), [0, 1, 2], "only the task that is waited for is announced");

  await api.client.runBatch(rows, { ...options, retryFailed: true });
  assert.equal(api.created(), 4, "a retry that succeeded is found again, not repeated");
});

void test("a retry that fails as well moves on to the next key, one new task per call", async () => {
  const api = server();
  api.outcomes.set("r1", "expired");
  const rows = prompts("r1");
  await failure(api.client.runBatch(rows, options));
  const again = await failure(api.client.runBatch(rows, { ...options, retryFailed: true }));
  assert.equal(api.created(), 2, "a row that fails during this call is not retried by the same call");
  assert.match(again.batchRows![0]!.idempotencyKey, /-0-r1$/);
  await failure(api.client.runBatch(rows, { ...options, retryFailed: true }));
  assert.equal(api.created(), 3);
  assert.match(api.keys().at(-1)!, /-0-r2$/);
});

void test("an account-level refusal stops new rows while accepted rows still finish", async () => {
  const api = server();
  api.refusals.set("r2", () =>
    Response.json({ error: { message: "Your balance is too low", code: "insufficient_balance" } }, { status: 402 }),
  );
  const error = await failure(api.client.runBatch(prompts("r1", "r2", "r3", "r4"), options));
  assert.ok(error instanceof SparkRayInsufficientBalanceError);
  assert.deepEqual(statuses(error), ["succeeded", "refused", "not_started", "not_started"]);
  assert.equal(error.batchRows![1]!.taskId, undefined);
  assert.equal(api.created(), 1);
});

void test("a lost create is reported as unknown with the key to send again", async () => {
  const api = server();
  api.refusals.set("r1", () => {
    throw new TypeError("fetch failed");
  });
  const rows = prompts("r1", "r2");
  const error = await failure(api.client.runBatch(rows, { ...options, concurrency: 1 }));
  assert.deepEqual(statuses(error), ["unknown", "not_started"]);
  assert.equal(error.batchRows![0]!.idempotencyKey, batchRowKey(batchIdentity(rows), 0));
});

void test("a task failure earlier in the list does not hide an abort", { timeout: 2_000 }, async () => {
  const api = server();
  api.outcomes.set("r1", "failed");
  api.state.held.add("r2");
  const controller = new AbortController();
  api.state.onPoll = (task) => {
    if (task.prompt === "r2" && api.created() === 3) setTimeout(() => controller.abort(), 5);
  };
  api.state.held.add("r3");
  const error = await failure(
    api.client.runBatch(prompts("r1", "r2", "r3", "r4"), { ...options, signal: controller.signal }),
  );
  assert.equal(error.name, "AbortError");
  assert.equal(error.cause, controller.signal.reason);
  assert.deepEqual(statuses(error), ["failed", "accepted", "accepted", "not_started"]);
  for (const row of error.batchRows!.slice(1, 3)) assert.equal((row.error as SparkRayError).taskId, row.taskId);
  assert.equal("batchRows" in (controller.signal.reason as object), false);
});

void test("retryFailed creates at most one task per row, even when the create itself fails and is retried", async () => {
  const api = server(2);
  const rows = prompts("r1", "r2");
  api.rejected.add("r1");
  const redo = { ...options, retryFailed: true };
  for (const expected of [1, 2, 3]) {
    const error = await failure(api.client.runBatch(rows, redo));
    assert.ok(error instanceof SparkRayTaskFailedError);
    assert.deepEqual(statuses(error), ["failed", "succeeded"]);
    const own = api.keys().filter((key) => key.startsWith(batchRowKey(batchIdentity(rows), 0)));
    assert.equal(own.length, expected, "the task that this call made is not mistaken for an older one");
    assert.equal(error.batchRows![0]!.idempotencyKey, own.at(-1));
  }
  api.rejected.clear();
  assert.equal((await api.client.runBatch(rows, redo)).length, 2);
  assert.equal(api.created(), 5);
});

void test("aborting with a plain value still reports the accepted task", async () => {
  for (const when of ["callback", "poll"] as const) {
    const api = server();
    const controller = new AbortController();
    const stop = () => controller.abort("stop");
    if (when === "poll") api.state.onPoll = stop;
    const error = await failure(
      api.client.runBatch(prompts("r1", "r2"), {
        ...options,
        concurrency: 1,
        signal: controller.signal,
        ...(when === "callback" ? { onAccepted: stop } : {}),
      }),
    );
    assert.ok(error instanceof SparkRayTransportError, when);
    assert.equal(error.cause, "stop");
    assert.equal(error.taskId, "sr_1");
    assert.equal(error.idempotencyKey, error.batchRows![0]!.idempotencyKey);
    assert.deepEqual(statuses(error), ["accepted", "not_started"]);
  }
});

void test("a batch callback that throws a plain value still reports the accepted task", async () => {
  const api = server();
  const error = await failure(
    api.client.runBatch(prompts("r1"), {
      ...options,
      onAccepted: () => {
        throw "disk full";
      },
    }),
  );
  assert.ok(error instanceof SparkRayTransportError);
  assert.equal(error.cause, "disk full");
  assert.equal(error.taskId, "sr_1");
});
