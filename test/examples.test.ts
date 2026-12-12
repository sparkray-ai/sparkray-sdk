import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { computeWebhookSignature } from "../src/index.js";

/* Runs from dist/test; the examples and README live at the repository root. */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const KEY = "sk-sr-test_0000";
const MODEL = "example/model/edit";

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function stubApi(): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const path = req.url ?? "";
      seen.push({ method: req.method ?? "", path, headers: req.headers, body: text ? JSON.parse(text) : undefined });
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json", "x-sparkray-request-id": "req_stub" });
        res.end(JSON.stringify(body));
      };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { message: "invalid api key", type: "authentication_error", code: "invalid_api_key", param: null } });
      if (req.method === "GET" && path === "/v1/models") {
        return send(200, { object: "list", data: [{ id: MODEL, object: "model", created: 1, owned_by: "example" }] });
      }
      if (req.method === "POST" && path === "/api/v1/jobs/quote") {
        return send(200, {
          code: 200,
          msg: "success",
          data: { serverTime: "2026-12-01T00:00:00Z", model: MODEL, amountUsd: "0.050000000", amount: "0.050000000", currency: "USD", unit: "image", quantity: "1", priceType: "estimate" },
        });
      }
      if (req.method === "POST" && path === "/v1/tasks") {
        return send(202, { taskId: "sr_example", id: "sr_example", model: MODEL, state: "queued", estimatedCost: "0.050000000", createdAt: "2026-12-01T00:00:00Z" });
      }
      if (req.method === "GET" && path === "/v1/tasks/sr_example") {
        return send(200, {
          taskId: "sr_example",
          model: MODEL,
          state: "succeeded",
          cost: "0.050000000",
          settled: true,
          createdAt: "2026-12-01T00:00:00Z",
          deadlineAt: "2026-12-01T00:20:00Z",
          contentState: "present",
          retention: { source: "platform" },
          output: { assets: [{ key: "out/0.png", mime: "image/png", url: "https://media.example/signed" }] },
        });
      }
      return send(404, { error: { message: "not found", type: "invalid_request_error", code: "not_found", param: null } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function runExample(
  file: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`examples/${file}`, ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

void test("check-connection lists model IDs with nothing but the key set", async () => {
  const api = await stubApi();
  try {
    const result = await runExample("check-connection.mjs", [], { SPARKRAY_API_KEY: KEY, SPARKRAY_API_BASE_URL: api.url });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Connected\. 1 models are available/);
    assert.match(result.stdout, new RegExp(MODEL));
    assert.deepEqual(api.seen.map((call) => `${call.method} ${call.path}`), ["GET /v1/models"]);
  } finally {
    await api.close();
  }
});

void test("quote prints the estimate and never creates a task", async () => {
  const api = await stubApi();
  try {
    const result = await runExample("quote.mjs", [MODEL, '{"prompt":"a lighthouse"}'], { SPARKRAY_API_KEY: KEY, SPARKRAY_API_BASE_URL: api.url });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Estimated: 0\.050000000 USD \(1 image\)/);
    assert.match(result.stdout, /not a locked price/);
    assert.deepEqual(api.seen.map((call) => `${call.method} ${call.path}`), ["POST /api/v1/jobs/quote"]);
    assert.deepEqual(api.seen[0]?.body, { model: MODEL, input: { prompt: "a lighthouse" } });
  } finally {
    await api.close();
  }
});

void test("run-guarded only quotes without --yes, and with --yes sends expectedCost and waits", async () => {
  const api = await stubApi();
  const env = { SPARKRAY_API_KEY: KEY, SPARKRAY_API_BASE_URL: api.url };
  try {
    const dry = await runExample("run-guarded.mjs", [MODEL, "{}", "--max-cost", "0.50"], env);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Would reserve 0\.050000000 USD .* Add --yes/);
    assert.deepEqual(api.seen.map((call) => call.path), ["/api/v1/jobs/quote"]);

    const over = await runExample("run-guarded.mjs", [MODEL, "{}", "--max-cost", "0.01", "--yes"], env);
    assert.notEqual(over.code, 0);
    assert.match(over.stderr, /SparkRayBudgetExceededError/);
    assert.equal(api.seen.filter((call) => call.path === "/v1/tasks").length, 0, "over budget creates nothing");

    const paid = await runExample("run-guarded.mjs", [MODEL, '{"prompt":"x"}', "--max-cost", "0.50", "--yes"], env);
    assert.equal(paid.code, 0, paid.stderr);
    assert.match(paid.stdout, /Accepted sr_example/);
    assert.match(paid.stdout, /sr_example succeeded; cost 0\.050000000 USD/);
    assert.match(paid.stdout, /output out\/0\.png image\/png/);
    assert.doesNotMatch(paid.stdout, /media\.example\/signed/, "signed URLs are not printed");
    const create = api.seen.find((call) => call.path === "/v1/tasks");
    assert.deepEqual(create?.body, { model: MODEL, input: { prompt: "x" }, expectedCost: "0.050000000" });
    assert.ok(create?.headers["idempotency-key"]);
  } finally {
    await api.close();
  }
});

void test("webhook-server accepts a signed delivery and rejects a forged one", async () => {
  const secret = "whsec_test_0000";
  const child = spawn(process.execPath, ["examples/webhook-server.mjs"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", SPARKRAY_WEBHOOK_SECRET: secret, PORT: "0" },
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${stdout}`)), 5_000);
      child.stdout.on("data", () => {
        const match = /listening on (\S+)/.exec(stdout);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });
    const body = JSON.stringify({ event: "task.succeeded", taskId: "sr_hook", model: MODEL, state: "succeeded", settled: true, cost: "0.05", createdAt: "2026-12-01T00:00:00Z" });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
      "content-type": "application/json",
      "x-sparkray-event": "task.succeeded",
      "x-sparkray-delivery": "dlv_1",
      "x-sparkray-timestamp": timestamp,
      "x-sparkray-signature": `v1=${computeWebhookSignature(timestamp, body, secret)}`,
    };
    assert.equal((await fetch(url, { method: "POST", headers, body })).status, 204);
    assert.equal((await fetch(url, { method: "POST", headers, body })).status, 204);
    const forged = await fetch(url, { method: "POST", headers: { ...headers, "x-sparkray-signature": `v1=${"0".repeat(64)}` }, body });
    assert.equal(forged.status, 400);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stdout.match(/task\.succeeded sr_hook succeeded/g)?.length, 1, "the redelivery is deduped");
    assert.match(stdout, /rejected: invalid_signature/);
  } finally {
    child.kill();
  }
});

void test("every README snippet marked as taken from an example matches that file", async () => {
  const readme = await readFile(new URL("README.md", `file://${ROOT}`), "utf8");
  const marked = [...readme.matchAll(/<!-- from (examples\/[\w.-]+) -->\n```(?:js|ts)\n([\s\S]*?)```/g)];
  assert.ok(marked.length >= 4, `expected the README to quote the examples, found ${marked.length}`);
  for (const [, file, snippet] of marked) {
    const source = await readFile(new URL(file!, `file://${ROOT}`), "utf8");
    assert.ok(source.includes(snippet!), `README snippet from ${file} does not match the file`);
  }
});
