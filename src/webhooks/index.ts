import { createHmac, timingSafeEqual } from "node:crypto";

import { SparkRayWebhookVerificationError, type WebhookVerificationReason } from "../sdk/errors.js";
import type { TaskState } from "../sdk/types.js";

export { SparkRayWebhookVerificationError, type WebhookVerificationReason };

/**
 * Webhook events. `task.failed` covers the `failed`, `expired` and `canceled` states - read
 * `state`. There is no `task.completed` event.
 */
export const WEBHOOK_EVENTS = ["task.succeeded", "task.failed", "webhook.test"] as const;
export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

/** Account notices. Only a registered endpoint that subscribed to them receives these. */
export const WEBHOOK_BILLING_EVENTS = ["billing.low_balance", "budget.threshold"] as const;
export type WebhookBillingEventName = (typeof WEBHOOK_BILLING_EVENTS)[number];

/** Header names, lower-cased as Node.js presents them. */
export const WEBHOOK_HEADERS = {
  event: "x-sparkray-event",
  delivery: "x-sparkray-delivery",
  timestamp: "x-sparkray-timestamp",
  signature: "x-sparkray-signature",
  previousSignature: "x-sparkray-previous-signature",
} as const;

/** Default accepted clock difference between the sender's timestamp and now. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * A task notification. Treat it as a hint: re-read `GET /v1/tasks/{taskId}` for the authoritative
 * record. `cost` is the final charge when `settled` is true.
 */
export interface WebhookTaskEvent {
  event: "task.succeeded" | "task.failed";
  taskId: string;
  model: string;
  state: TaskState;
  settled: boolean;
  cost: string;
  createdAt: string;
  completedAt?: string | undefined;
  /** Model-specific; URLs inside are short-lived. */
  output?: unknown;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
}

/** Sent by the console's "send test" action. */
export interface WebhookTestEvent {
  event: "webhook.test";
  test: true;
  version: 1;
}

export type WebhookEvent = WebhookTaskEvent | WebhookTestEvent;

/** The available balance fell below the account's alert threshold. Amounts are decimal USD. */
export interface WebhookLowBalanceEvent {
  event: "billing.low_balance";
  /** The notice's ID. */
  id: string;
  createdAt: string;
  /** The available balance when the notice was raised. */
  balanceUsd: string;
  thresholdUsd: string;
}

/** A workspace or API key reached 80% or 100% of its daily or monthly spend cap. */
export interface WebhookBudgetThresholdEvent {
  event: "budget.threshold";
  /** The notice's ID. */
  id: string;
  createdAt: string;
  workspaceId?: string | undefined;
  /** Set when the cap belongs to one API key; absent for a workspace cap. */
  apiKeyId?: string | undefined;
  period: "daily" | "monthly";
  /** The UTC period the cap covers: `YYYY-MM-DD` for a day, `YYYY-MM` for a month. */
  periodStart: string;
  /** Percent of the cap: 80 or 100. */
  threshold: number;
  /** `warning` at 80%, `reached` at 100%. */
  level: "warning" | "reached";
  spentUsd: string;
  capUsd: string;
}

export type WebhookBillingEvent = WebhookLowBalanceEvent | WebhookBudgetThresholdEvent;

/**
 * Everything the verifier can return. Name it for an endpoint that subscribes to the billing
 * events: `verifyWebhook<AnyWebhookEvent>(...)`. {@link WebhookEvent} stays the default so code
 * that handles only task and test events keeps compiling.
 */
export type AnyWebhookEvent = WebhookEvent | WebhookBillingEvent;

export interface VerifyWebhookOptions {
  /** The request body exactly as received, before any JSON parsing. */
  rawBody: string | Uint8Array;
  /**
   * The signing secret: the account webhook signing key for a per-task `webhookUrl`, or the
   * endpoint's own secret for a registered endpoint. Pass several during a rotation.
   */
  secret: string | readonly string[];
  /** `X-SparkRay-Timestamp` (Unix seconds). */
  timestamp: string | null | undefined;
  /** `X-SparkRay-Signature` (`v1=<hex>`). */
  signature: string | null | undefined;
  /** `X-SparkRay-Previous-Signature`, sent during a secret rotation. */
  previousSignature?: string | null | undefined;
  /** `X-SparkRay-Delivery`, passed through so you can dedupe on it. */
  deliveryId?: string | null | undefined;
  /** Default 300. */
  toleranceSeconds?: number | undefined;
  now?: (() => number) | undefined;
  /** Default 1 MiB. */
  maxBodyBytes?: number | undefined;
}

export interface VerifiedWebhook<T extends AnyWebhookEvent = WebhookEvent> {
  event: T;
  /** Delivery ID; dedupe on it. */
  deliveryId: string | undefined;
  /** Unix seconds. */
  timestamp: number;
  /** Present for task events. */
  taskId: string | undefined;
}

const SIGNATURE_HEX = /^[0-9a-f]{64}$/;

function rawBytes(rawBody: string | Uint8Array): Uint8Array {
  return typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
}

/**
 * `hex(HMAC-SHA256(secret, "<timestamp>.<raw body>"))`, without the `v1=` prefix. Useful for tests
 * and for signing your own fixtures.
 */
export function computeWebhookSignature(
  timestamp: string | number,
  rawBody: string | Uint8Array,
  secret: string,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(rawBytes(rawBody))
    .digest("hex");
}

/** The hex digests a header carries (`v1=<hex>`, possibly several separated by commas). */
function signaturesIn(header: string | null | undefined): Buffer[] {
  if (typeof header !== "string") return [];
  const found: Buffer[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith("v1=")) continue;
    const hex = trimmed.slice(3).toLowerCase();
    if (SIGNATURE_HEX.test(hex)) found.push(Buffer.from(hex, "hex"));
  }
  return found;
}

function isWebhookEvent(value: unknown): value is AnyWebhookEvent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.event === "webhook.test") return true;
  if (record.event === "billing.low_balance" || record.event === "budget.threshold") {
    return typeof record.id === "string" && record.id !== "";
  }
  return (
    (record.event === "task.succeeded" || record.event === "task.failed") &&
    typeof record.taskId === "string" &&
    record.taskId !== ""
  );
}

/**
 * Verify a webhook delivery and parse it:
 *
 * 1. The signature is checked over the RAW body with a constant-time compare. Either
 *    `X-SparkRay-Signature` or `X-SparkRay-Previous-Signature` may match, with any of the given
 *    secrets.
 * 2. The timestamp must be within `toleranceSeconds` (default 300) of now.
 * 3. The body must be a known event.
 *
 * Throws {@link SparkRayWebhookVerificationError} with a `reason` otherwise. Answer 2xx quickly,
 * dedupe on `deliveryId`, and re-read the task for the authoritative record. An endpoint that
 * subscribes to the billing events should call `verifyWebhook<AnyWebhookEvent>(...)`.
 */
export function verifyWebhook<T extends AnyWebhookEvent = WebhookEvent>(
  options: VerifyWebhookOptions,
): VerifiedWebhook<T> {
  const bytes = rawBytes(options.rawBody);
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  if (bytes.byteLength > maxBodyBytes) {
    throw new SparkRayWebhookVerificationError("body_too_large", `webhook body exceeds ${maxBodyBytes} bytes`);
  }
  const secrets = (typeof options.secret === "string" ? [options.secret] : [...options.secret]).filter(
    (secret) => typeof secret === "string" && secret.trim() !== "",
  );
  if (secrets.length === 0) {
    throw new SparkRayWebhookVerificationError("invalid_secret", "webhook secret is required");
  }
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (!Number.isInteger(toleranceSeconds) || toleranceSeconds < 0 || toleranceSeconds > 86_400) {
    throw new TypeError("toleranceSeconds must be an integer between 0 and 86400");
  }
  const timestampText = options.timestamp ?? "";
  if (!/^\d{1,15}$/.test(timestampText)) {
    throw new SparkRayWebhookVerificationError("invalid_timestamp", "webhook timestamp must be Unix seconds");
  }

  const supplied = [...signaturesIn(options.signature), ...signaturesIn(options.previousSignature)];
  if (supplied.length === 0) {
    throw new SparkRayWebhookVerificationError(
      "missing_signature",
      "X-SparkRay-Signature is missing or not in the v1=<hex> form",
    );
  }
  let matched = false;
  for (const secret of secrets) {
    const expected = Buffer.from(computeWebhookSignature(timestampText, bytes, secret), "hex");
    for (const candidate of supplied) {
      // Evaluate every pair so the time taken does not depend on which one matched.
      if (timingSafeEqual(expected, candidate)) matched = true;
    }
  }
  if (!matched) {
    throw new SparkRayWebhookVerificationError("invalid_signature", "webhook signature does not match");
  }

  const timestamp = Number(timestampText);
  const nowSeconds = Math.floor((options.now ?? Date.now)() / 1_000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new SparkRayWebhookVerificationError("stale_timestamp", "webhook timestamp is outside the tolerance window");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new SparkRayWebhookVerificationError("invalid_json", "webhook body is not valid JSON");
  }
  if (!isWebhookEvent(payload)) {
    throw new SparkRayWebhookVerificationError("invalid_payload", "webhook body is not a known SparkRay event");
  }
  const deliveryId = typeof options.deliveryId === "string" && options.deliveryId !== "" ? options.deliveryId : undefined;
  return {
    event: payload as T,
    deliveryId,
    timestamp,
    taskId: payload.event === "task.succeeded" || payload.event === "task.failed" ? payload.taskId : undefined,
  };
}

/** Anything that maps header names to values: a Fetch `Headers`, or Node's `IncomingHttpHeaders`. */
export type WebhookRequestHeaders =
  | Headers
  | Record<string, string | readonly string[] | undefined>;

function header(headers: WebhookRequestHeaders, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const record = headers as Record<string, string | readonly string[] | undefined>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  const value = key === undefined ? undefined : record[key];
  return typeof value === "string" ? value : value?.[0];
}

export interface VerifyWebhookRequestOptions
  extends Omit<VerifyWebhookOptions, "timestamp" | "signature" | "previousSignature" | "deliveryId"> {
  headers: WebhookRequestHeaders;
}

/** {@link verifyWebhook}, reading the `X-SparkRay-*` headers for you. */
export function verifyWebhookRequest<T extends AnyWebhookEvent = WebhookEvent>(
  options: VerifyWebhookRequestOptions,
): VerifiedWebhook<T> {
  const { headers, ...rest } = options;
  return verifyWebhook<T>({
    ...rest,
    timestamp: header(headers, WEBHOOK_HEADERS.timestamp),
    signature: header(headers, WEBHOOK_HEADERS.signature),
    previousSignature: header(headers, WEBHOOK_HEADERS.previousSignature),
    deliveryId: header(headers, WEBHOOK_HEADERS.delivery),
  });
}
