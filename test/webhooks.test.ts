import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import {
  computeWebhookSignature,
  SparkRayError,
  SparkRayWebhookVerificationError,
  verifyWebhook,
  verifyWebhookRequest,
  WEBHOOK_BILLING_EVENTS,
  WEBHOOK_EVENTS,
  type AnyWebhookEvent,
  type WebhookBudgetThresholdEvent,
  type WebhookEvent,
  type WebhookTaskEvent,
} from "../src/index.js";
import * as webhooksEntry from "../src/webhooks/index.js";

const secret = "whsec_test_0000";
const timestamp = "1788134400";
const now = (): number => 1_788_134_400_000;

const succeeded = JSON.stringify({
  event: "task.succeeded",
  taskId: "sr_1",
  model: "example/model/edit",
  state: "succeeded",
  settled: true,
  cost: "0.050000000",
  createdAt: "2026-09-01T00:00:00Z",
  completedAt: "2026-09-01T00:00:30Z",
  output: { assets: [{ key: "out/0.png" }] },
});

function sign(body: string, key = secret, at = timestamp): string {
  return `v1=${computeWebhookSignature(at, body, key)}`;
}

function rejectsWith(reason: string, run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof SparkRayWebhookVerificationError, String(error));
    assert.ok(error instanceof SparkRayError);
    assert.equal(error.reason, reason);
    return true;
  });
}

void test("the signature is hex HMAC-SHA256 over '<timestamp>.<raw body>'", () => {
  const expected = createHmac("sha256", secret).update(`${timestamp}.${succeeded}`).digest("hex");
  assert.equal(computeWebhookSignature(timestamp, succeeded, secret), expected);
  assert.equal(computeWebhookSignature(Number(timestamp), Buffer.from(succeeded), secret), expected);
});

void test("verifies a task event over the raw body and returns the event, task ID and delivery ID", () => {
  const result = verifyWebhook<WebhookTaskEvent>({
    rawBody: succeeded,
    secret,
    timestamp,
    signature: sign(succeeded),
    deliveryId: "dlv_1",
    now,
  });
  assert.equal(result.event.event, "task.succeeded");
  assert.equal(result.event.cost, "0.050000000");
  assert.equal(result.taskId, "sr_1");
  assert.equal(result.deliveryId, "dlv_1");
  assert.equal(result.timestamp, 1_788_134_400);
  assert.equal("actualCost" in result.event, false);
});

void test("reads the headers of a request, including Node's lower-cased header object", () => {
  const fetchHeaders = new Headers({
    "X-SparkRay-Event": "task.succeeded",
    "X-SparkRay-Delivery": "dlv_2",
    "X-SparkRay-Timestamp": timestamp,
    "X-SparkRay-Signature": sign(succeeded),
  });
  assert.equal(verifyWebhookRequest({ headers: fetchHeaders, rawBody: succeeded, secret, now }).deliveryId, "dlv_2");
  const nodeHeaders = {
    "x-sparkray-delivery": "dlv_3",
    "x-sparkray-timestamp": timestamp,
    "x-sparkray-signature": sign(succeeded),
  };
  assert.equal(verifyWebhookRequest({ headers: nodeHeaders, rawBody: succeeded, secret, now }).taskId, "sr_1");
});

void test("during a rotation either header may match, and several secrets may be given", () => {
  const rotated = {
    rawBody: succeeded,
    timestamp,
    signature: sign(succeeded, "whsec_new_0000"),
    previousSignature: sign(succeeded, secret),
    now,
  };
  assert.equal(verifyWebhook({ ...rotated, secret }).taskId, "sr_1");
  assert.equal(verifyWebhook({ ...rotated, secret: "whsec_new_0000" }).taskId, "sr_1");
  assert.equal(verifyWebhook({ ...rotated, secret: ["whsec_other_0000", "whsec_new_0000"] }).taskId, "sr_1");
  rejectsWith("invalid_signature", () => verifyWebhook({ ...rotated, secret: "whsec_other_0000" }));
});

void test("rejects body tampering, a signature over another timestamp and a missing signature", () => {
  rejectsWith("invalid_signature", () =>
    verifyWebhook({ rawBody: succeeded.replace("0.050000000", "0.000000000"), secret, timestamp, signature: sign(succeeded), now }),
  );
  rejectsWith("invalid_signature", () =>
    verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: sign(succeeded, secret, "1788134401"), now }),
  );
  rejectsWith("missing_signature", () => verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: undefined, now }));
  rejectsWith("missing_signature", () =>
    verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: computeWebhookSignature(timestamp, succeeded, secret), now }),
  );
  rejectsWith("missing_signature", () => verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: "v1=abc", now }));
});

void test("checks the signature before reporting a stale timestamp, and honors the tolerance", () => {
  const old = "1788134000";
  rejectsWith("invalid_signature", () =>
    verifyWebhook({ rawBody: succeeded, secret, timestamp: old, signature: sign(succeeded), now }),
  );
  rejectsWith("stale_timestamp", () =>
    verifyWebhook({ rawBody: succeeded, secret, timestamp: old, signature: sign(succeeded, secret, old), now }),
  );
  const atEdge = String(1_788_134_400 - 300);
  assert.equal(
    verifyWebhook({ rawBody: succeeded, secret, timestamp: atEdge, signature: sign(succeeded, secret, atEdge), now }).taskId,
    "sr_1",
  );
  assert.equal(
    verifyWebhook({ rawBody: succeeded, secret, timestamp: old, signature: sign(succeeded, secret, old), now, toleranceSeconds: 600 }).taskId,
    "sr_1",
  );
  rejectsWith("invalid_timestamp", () => verifyWebhook({ rawBody: succeeded, secret, timestamp: "1.5", signature: sign(succeeded), now }));
  assert.throws(
    () => verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: sign(succeeded), now, toleranceSeconds: -1 }),
    TypeError,
  );
});

void test("accepts the test event and task.failed, and refuses unknown events", () => {
  const ping = JSON.stringify({ event: "webhook.test", test: true, version: 1 });
  const verified = verifyWebhook({ rawBody: ping, secret, timestamp, signature: sign(ping), now });
  assert.equal(verified.event.event, "webhook.test");
  assert.equal(verified.taskId, undefined);

  const failed = JSON.stringify({
    event: "task.failed",
    taskId: "sr_2",
    model: "example/model/edit",
    state: "expired",
    settled: true,
    cost: "0.000000000",
    createdAt: "2026-09-01T00:00:00Z",
    errorCode: "deadline_exceeded",
  });
  const failure = verifyWebhook<WebhookTaskEvent>({ rawBody: failed, secret, timestamp, signature: sign(failed), now });
  assert.equal(failure.event.state, "expired");

  const completed = JSON.stringify({ event: "task.completed", taskId: "sr_3" });
  rejectsWith("invalid_payload", () => verifyWebhook({ rawBody: completed, secret, timestamp, signature: sign(completed), now }));
  const garbage = "not json";
  rejectsWith("invalid_json", () => verifyWebhook({ rawBody: garbage, secret, timestamp, signature: sign(garbage), now }));
  assert.deepEqual([...WEBHOOK_EVENTS], ["task.succeeded", "task.failed", "webhook.test"]);
});

void test("accepts both billing notices with their amounts, and still refuses other events", () => {
  const low = JSON.stringify({
    event: "billing.low_balance",
    balanceUsd: "1.250000000",
    thresholdUsd: "5.000000000",
    id: "nt_low",
    createdAt: "2026-09-01T00:00:00Z",
  });
  const options = (rawBody: string) => ({ rawBody, secret, timestamp, signature: sign(rawBody), now });
  const balance = verifyWebhook<AnyWebhookEvent>(options(low));
  assert.ok(balance.event.event === "billing.low_balance");
  assert.equal(balance.event.balanceUsd, "1.250000000");
  assert.equal(balance.event.thresholdUsd, "5.000000000");
  assert.equal(balance.taskId, undefined);

  const cap = JSON.stringify({
    event: "budget.threshold",
    workspaceId: "ws_1",
    apiKeyId: "key_1",
    period: "monthly",
    periodStart: "2026-09",
    threshold: 80,
    level: "warning",
    spentUsd: "8.000000000",
    capUsd: "10.000000000",
    id: "nt_cap",
    createdAt: "2026-09-01T00:00:00Z",
  });
  const budget = verifyWebhookRequest<WebhookBudgetThresholdEvent>({
    headers: { "x-sparkray-timestamp": timestamp, "x-sparkray-signature": sign(cap), "x-sparkray-delivery": "dlv_4" },
    rawBody: cap,
    secret,
    now,
  });
  assert.equal(budget.event.level, "warning");
  assert.equal(budget.event.threshold, 80);
  assert.equal(budget.deliveryId, "dlv_4");
  assert.deepEqual([...WEBHOOK_BILLING_EVENTS], ["billing.low_balance", "budget.threshold"]);

  for (const body of [
    JSON.stringify({ event: "billing.low_balance", balanceUsd: "1" }),
    JSON.stringify({ event: "billing.refund", id: "nt_1" }),
  ]) {
    rejectsWith("invalid_payload", () => verifyWebhook(options(body)));
  }
});

void test("code written for task and test events compiles unchanged", () => {
  const { event } = verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: sign(succeeded), now });
  const received: WebhookEvent = event;
  const state: string = received.event === "webhook.test" ? "test" : received.state;
  assert.equal(state, "succeeded");
});

void test("refuses an empty secret and an oversized body before doing any work", () => {
  rejectsWith("invalid_secret", () => verifyWebhook({ rawBody: succeeded, secret: " ", timestamp, signature: sign(succeeded), now }));
  rejectsWith("body_too_large", () =>
    verifyWebhook({ rawBody: succeeded, secret, timestamp, signature: sign(succeeded), now, maxBodyBytes: 10 }),
  );
});

void test("the ./webhooks entry point exports the same verifier and error class", () => {
  assert.equal(webhooksEntry.verifyWebhook, verifyWebhook);
  assert.equal(webhooksEntry.SparkRayWebhookVerificationError, SparkRayWebhookVerificationError);
});
