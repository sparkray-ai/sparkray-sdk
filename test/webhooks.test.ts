import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import {
  computeWebhookSignature,
  SparkRayError,
  SparkRayWebhookVerificationError,
  verifyWebhook,
  verifyWebhookRequest,
  WEBHOOK_EVENTS,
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
