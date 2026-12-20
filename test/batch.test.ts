import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareQuotes, SparkRayBudgetExceededError, SparkRayClient, type TaskRecord } from "../src/index.js";

const rows = [{ model: "a" }, { model: "b" }, { model: "a" }];
function fixture() {
  const client = new SparkRayClient({ apiKey: "test" });
  const keys: string[] = [];
  let calls = 0,
    active = 0,
    peak = 0;
  client.quoteTask = async ({ model }) => {
    calls++;
    return { amountUsd: model === "b" ? "0.2" : "0.10", maxAmountUsd: "0.20" };
  };
  client.createTask = async (row, options) => {
    assert.equal(calls % 3, 0);
    assert.equal(row.expectedCost, row.model === "b" ? "0.2" : "0.10");
    keys.push(options!.idempotencyKey!);
    peak = Math.max(++active, peak);
    return {
      taskId: String(keys.length),
      state: "queued",
      pendingVerification: false,
      idempotencyKey: options!.idempotencyKey!,
    };
  };
  client.waitForTask = async (taskId) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return { taskId, model: "a", state: "succeeded" };
  };
  return { client, keys, peak: () => peak };
}

void test("whole worst case is checked before the first paid request", async () => {
  const { client, keys } = fixture();
  await assert.rejects(client.runBatch(rows, { maxTotalCostUsd: "0.599999999" }), SparkRayBudgetExceededError);
  await assert.rejects(client.runBatch(rows, { maxTotalCostUsd: "1", concurrency: 0 }));
  client.quoteTask = async () => ({ amountUsd: "0.1", maxAmountUsd: "bad" });
  await assert.rejects(client.runBatch(rows, { maxTotalCostUsd: "1" }));
  assert.deepEqual(keys, []);
});

void test("bounded in-order results and stable keys for identical rows on replay", async () => {
  const { client, keys, peak } = fixture();
  const options = { maxTotalCostUsd: "0.6", concurrency: 2 };
  const tasks = await client.runBatch(rows, options);
  assert.deepEqual(
    tasks.map((t) => t.taskId),
    ["1", "2", "3"],
  );
  await client.runBatch(rows, options);
  assert.equal(peak(), 2);
  assert.equal(new Set(keys).size, 3);
  assert.deepEqual(keys.slice(0, 3), keys.slice(3));
  await client.runBatch(rows, { ...options, batchId: "new" });
  assert.equal(new Set(keys).size, 6);
});

void test("compare quotes preserves unpriced candidates last", async () => {
  const { client } = fixture();
  client.quoteTask = async ({ model }) => (model === "x" ? {} : { amountUsd: model });
  const result = await compareQuotes(client, ["10", "x", "2"], {});
  assert.deepEqual(
    result.map((r) => r.model),
    ["2", "10", "x"],
  );
  await assert.rejects(compareQuotes(client, ["one"], {}));
});

void test("downloads use fresh tickets, private files and no API headers or overwrites", async (t) => {
  const { client } = fixture();
  const dir = await mkdtemp(join(tmpdir(), "sdk-download-"));
  t.after(() => rm(dir, { recursive: true }));
  const task: TaskRecord = {
    taskId: "task",
    model: "m",
    state: "succeeded",
    output: { assets: [{ key: "../a.png" }, { key: "b", unavailable: true }] },
  };
  client.createDownloadUrl = async (_, key) => ({ key: key!, url: "https://files.test/fresh", expiresAt: "" });
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, "https://files.test/fresh");
    assert.equal(init?.headers, undefined);
    return new Response("image");
  };
  await assert.rejects(client.downloadOutputs(task, dir, async () => new Response(null, { status: 500 })));
  assert.deepEqual(await readdir(dir), []);
  const paths = await client.downloadOutputs(task, dir, transport);
  assert.deepEqual(paths, [join(dir, "task-1-a.png")]);
  assert.equal(await readFile(paths[0]!, "utf8"), "image");
  await assert.rejects(client.downloadOutputs(task, dir, transport), /EEXIST/);
});

void test("failed multi-output downloads can be retried in the same folder", async (t) => {
  const { client } = fixture();
  const dir = await mkdtemp(join(tmpdir(), "sdk-multi-"));
  t.after(() => rm(dir, { recursive: true }));
  const task: TaskRecord = {
    taskId: "task",
    model: "m",
    state: "succeeded",
    output: { assets: ["https://files.test/one", "https://files.test/two"] },
  };
  await assert.rejects(
    client.downloadOutputs(
      task,
      dir,
      async (url) => new Response("content", { status: String(url).endsWith("/two") ? 500 : 200 }),
    ),
  );
  assert.deepEqual(await readdir(dir), []);
  assert.equal((await client.downloadOutputs(task, dir, async () => new Response("ok"))).length, 2);
  const single = { ...task, output: { url: "https://files.test/name.png?signature=private" } };
  assert.deepEqual(await client.downloadOutputs(single, dir, async () => new Response("ok")), [
    join(dir, "task-1-name.png"),
  ]);
});
