import type { BatchRow, TaskQuote, TaskRecord } from "./types.js";

/**
 * Machine-readable reasons a job-surface (`/api/v1/*`) failure may carry as `data.reason`.
 *
 * - `INVALID_FILTER` (400): a list filter or cursor was not accepted.
 * - `ASSET_UNAVAILABLE` (400 / 410): a media reference or saved asset is no longer available.
 * - `QUOTE_REQUIRED` (400): `expectedCost` was sent but is not a positive decimal.
 * - `CONFLICT` (409): the request conflicts with the current state.
 * - `LIBRARY_FULL` (409): the asset library has no room left.
 * - `RETRY_UNAVAILABLE` (409): the task cannot be retried (being verified, content purged, never accepted).
 * - `RETRY_IN_BATCH` (409): the task belongs to a batch and cannot be retried on its own.
 *
 * Treat the set as open: {@link SparkRayApiError.reason} carries any string the server sends,
 * unchanged, and an unknown one is best handled like an absent reason.
 */
export const ERROR_REASONS = [
  "ASSET_UNAVAILABLE",
  "CONFLICT",
  "INVALID_FILTER",
  "LIBRARY_FULL",
  "QUOTE_REQUIRED",
  "RETRY_IN_BATCH",
  "RETRY_UNAVAILABLE",
] as const;

export type KnownErrorReason = (typeof ERROR_REASONS)[number];

/** A known reason, or any other string the server sends (kept verbatim, never dropped). */
export type SparkRayErrorReason = KnownErrorReason | (string & {});

export function isKnownErrorReason(value: unknown): value is KnownErrorReason {
  return typeof value === "string" && (ERROR_REASONS as readonly string[]).includes(value);
}

/** @deprecated Renamed to {@link ERROR_REASONS}; the values now follow the contract. */
export const ASSET_ERROR_REASONS = ERROR_REASONS;
/** @deprecated Renamed to {@link isKnownErrorReason}. */
export const isAssetErrorReason = isKnownErrorReason;

/** Root of every error this SDK raises on purpose. `instanceof SparkRayError` catches them all. */
export class SparkRayError extends Error {
  /* `declare` keeps these off errors that have nothing to report. */
  /** The task this error is about. It was created: read it by ID. Submitting again is a second paid task. */
  declare readonly taskId?: string | undefined;
  /** The key the create was sent with, including a generated one. */
  declare readonly idempotencyKey?: string | undefined;
  /**
   * Set when a create or a paid rewrite failed. `true`: this call may have made and paid for it, so
   * send the same request again unchanged with `idempotencyKey`. `false`: this call made nothing. It
   * does not cover earlier calls with the same key: if one of those was `true`, it still is. A 409
   * from `enhancePrompt()` is `true`, because the rewrite that holds the key may still be running.
   */
  declare readonly outcomeUnknown?: boolean | undefined;
  /** Set on the error `runBatch` throws: every row, in input order. Not enumerable. */
  declare readonly batchRows?: readonly BatchRow[] | undefined;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SparkRayError";
  }
}

/** Which response dialect an API error was parsed from. */
export type ErrorDialect = "unified" | "job" | "foreign";

export interface SparkRayApiErrorOptions {
  status: number;
  /**
   * The business code: a number on the job surface (`40201`, `40901`, …, or the HTTP-like `400`,
   * `404`, …), a string on the unified surface (`invalid_api_key`, `task_creation_failed`, …).
   */
  code?: number | string | undefined;
  /** The unified surface's `error.type` (`authentication_error`, `api_error`, …). */
  type?: string | undefined;
  requestId?: string | undefined;
  retryAfterSeconds?: number | undefined;
  rateLimitLimit?: number | undefined;
  rateLimitRemaining?: number | undefined;
  /** The job surface's `data.reason`, when the server sent one. */
  reason?: SparkRayErrorReason | undefined;
  /**
   * The raw reply, truncated, and only when it was not a platform response - which means it was
   * not written by the platform. It names the layer that answered instead.
   */
  responseBody?: string | undefined;
  dialect?: ErrorDialect | undefined;
  /** The key capability the failed route needs, when the SDK knows it. */
  capability?: string | undefined;
}

/**
 * An HTTP error answered by the API (or by something standing in front of it). Exposes the same
 * fields whichever dialect answered: `status`, `code`, `type`, `message`, `reason`, `requestId`.
 */
export class SparkRayApiError extends SparkRayError {
  readonly status: number;
  readonly code: number | string | undefined;
  readonly type: string | undefined;
  readonly requestId: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly rateLimitLimit: number | undefined;
  readonly rateLimitRemaining: number | undefined;
  /**
   * The failure envelope's `data.reason`, when the server sent one. Branch on this (or on the
   * error class, `status` and `code`) rather than on `message`.
   */
  readonly reason: SparkRayErrorReason | undefined;
  readonly responseBody: string | undefined;
  readonly dialect: ErrorDialect | undefined;
  readonly capability: string | undefined;

  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message);
    this.name = "SparkRayApiError";
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
    this.requestId = options.requestId;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.rateLimitLimit = options.rateLimitLimit;
    this.rateLimitRemaining = options.rateLimitRemaining;
    this.reason = options.reason;
    this.responseBody = options.responseBody;
    this.dialect = options.dialect;
    this.capability = options.capability;
  }
}

/** 400: the request itself was not accepted (missing field, bad filter, unsupported parameter). */
export class SparkRayInvalidRequestError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayInvalidRequestError";
  }
}

/** 401: the key is missing, malformed, unknown, revoked or expired, or the account is inactive. */
export class SparkRayAuthenticationError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayAuthenticationError";
  }
}

/**
 * Why a 403 was raised:
 * - `model_not_allowed`: this key may not use the requested model (job code 40301).
 * - `ip_not_allowed`: the client IP is not on the key's allow list (job code 40302).
 * - `missing_capability`: the key lacks the permission this route needs (see `capability`).
 * - `forbidden`: refused for another or unstated reason. Also the kind of
 *   {@link SparkRayEmailNotVerifiedError} and {@link SparkRayModelUnavailableError}.
 */
export type PermissionDeniedKind =
  | "model_not_allowed"
  | "ip_not_allowed"
  | "missing_capability"
  | "forbidden";

/** 403. Never a balance problem: topping up does not help. */
export class SparkRayPermissionError extends SparkRayApiError {
  readonly kind: PermissionDeniedKind;

  constructor(message: string, options: SparkRayApiErrorOptions & { kind: PermissionDeniedKind }) {
    super(message, options);
    this.name = "SparkRayPermissionError";
    this.kind = options.kind;
  }
}

/** 403 / 40310: verify the account's email address first. The key's permissions are not the cause. */
export class SparkRayEmailNotVerifiedError extends SparkRayPermissionError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, { ...options, kind: "forbidden" });
    this.name = "SparkRayEmailNotVerifiedError";
  }
}

/** 403 / 40303: the account cannot use this model. Changing the key does not help. */
export class SparkRayModelUnavailableError extends SparkRayPermissionError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, { ...options, kind: "forbidden" });
    this.name = "SparkRayModelUnavailableError";
  }
}

/** 402 that matched neither a balance nor a spend-cap signal. */
export class SparkRayPaymentRequiredError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayPaymentRequiredError";
  }
}

/** 402 / 40201: the account balance cannot cover the reservation. Nothing was created. */
export class SparkRayInsufficientBalanceError extends SparkRayPaymentRequiredError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayInsufficientBalanceError";
  }
}

/** 402 / 40202: a key or workspace spend cap is reached. Nothing was created. */
export class SparkRaySpendCapExceededError extends SparkRayPaymentRequiredError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRaySpendCapExceededError";
  }
}

/** 404: unknown task, model or route - also a task created by another key. */
export class SparkRayNotFoundError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayNotFoundError";
  }
}

/** 409 that is neither a price change nor an idempotency conflict (for example `RETRY_UNAVAILABLE`). */
export class SparkRayConflictError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayConflictError";
  }
}

/**
 * 409 / 40901: the reservation would exceed the `expectedCost` that was sent. Nothing was created.
 * Quote again, show the new price, and submit only after a fresh confirmation - the SDK never
 * resubmits at a higher price on its own.
 */
export class SparkRayPriceChangedError extends SparkRayConflictError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayPriceChangedError";
  }
}

/** 409: this idempotency key was already used for a different request. Use a new key. */
export class SparkRayIdempotencyConflictError extends SparkRayConflictError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayIdempotencyConflictError";
  }
}

/** 410: the output is no longer available. */
export class SparkRayGoneError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayGoneError";
  }
}

/** 429: the account's request rate limit. Honor `retryAfterSeconds` when present, else back off. */
export class SparkRayRateLimitError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayRateLimitError";
  }
}

/**
 * 429 / 42901: too many active tasks. It clears only when a running task finishes, so it is never
 * retried automatically.
 */
export class SparkRayConcurrencyLimitError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayConcurrencyLimitError";
  }
}

/** 5xx that is not a pricing outage. */
export class SparkRayServerError extends SparkRayApiError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayServerError";
  }
}

/** 503 from the quote endpoint, or "pricing is temporarily unavailable" on create. Retry later. */
export class SparkRayPricingUnavailableError extends SparkRayServerError {
  constructor(message: string, options: SparkRayApiErrorOptions) {
    super(message, options);
    this.name = "SparkRayPricingUnavailableError";
  }
}

/** The request did not complete: DNS, connection reset, TLS, cancelled, or an oversized body. */
export class SparkRayTransportError extends SparkRayError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SparkRayTransportError";
  }
}

export class SparkRayTimeoutError extends SparkRayTransportError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`request exceeded the local ${timeoutMs}ms timeout`);
    this.name = "SparkRayTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Why a quote cannot be used as a price:
 * - `missing_amount`: neither `amountUsd` nor `amount` is present.
 * - `malformed_amount`: the amount is not a decimal USD string.
 * - `non_positive_amount`: the amount is zero or negative.
 * - `unsupported_currency`: the quote is not in USD.
 * - `invalid_response`: the quote response is not an object.
 */
export type QuoteUnusableReason =
  | "missing_amount"
  | "malformed_amount"
  | "non_positive_amount"
  | "unsupported_currency"
  | "invalid_response";

/** Client-side fail-closed: the quote carries no usable price, so nothing was created. */
export class SparkRayQuoteUnusableError extends SparkRayError {
  readonly reason: QuoteUnusableReason;
  readonly quote: unknown;

  constructor(reason: QuoteUnusableReason, quote: unknown) {
    super(
      `the quote has no usable price (${reason.replaceAll("_", " ")}); nothing was created`,
    );
    this.name = "SparkRayQuoteUnusableError";
    this.reason = reason;
    this.quote = quote;
  }
}

/** Client-side: the worst-case quoted amount is above `maxCostUsd`, so nothing was created. */
export class SparkRayBudgetExceededError extends SparkRayError {
  readonly worstCaseUsd: string;
  readonly maxCostUsd: string;
  readonly quote: TaskQuote;

  constructor(worstCaseUsd: string, maxCostUsd: string, quote: TaskQuote) {
    super(
      `the quoted worst case of ${worstCaseUsd} USD is above the ${maxCostUsd} USD limit; nothing was created`,
    );
    this.name = "SparkRayBudgetExceededError";
    this.worstCaseUsd = worstCaseUsd;
    this.maxCostUsd = maxCostUsd;
    this.quote = quote;
  }
}

/** Client-side: the `confirm` callback did not approve the quoted price, so nothing was created. */
export class SparkRaySpendDeclinedError extends SparkRayError {
  readonly quote: TaskQuote;

  constructor(quote: TaskQuote) {
    super("the quoted price was not confirmed; nothing was created");
    this.name = "SparkRaySpendDeclinedError";
    this.quote = quote;
  }
}

/**
 * The local wait ran out before the task reached a terminal state. The task keeps running and is
 * billed normally: keep `taskId` and resume polling - never resubmit.
 */
export class SparkRayWaitTimeoutError extends SparkRayError {
  readonly taskId: string;
  readonly timeoutMs: number;
  readonly lastTask: TaskRecord | undefined;

  constructor(taskId: string, timeoutMs: number, lastTask?: TaskRecord) {
    super(
      `task ${taskId} did not reach a terminal state within ${timeoutMs}ms; it is still running - resume polling, do not resubmit`,
    );
    this.name = "SparkRayWaitTimeoutError";
    this.taskId = taskId;
    this.timeoutMs = timeoutMs;
    this.lastTask = lastTask;
  }
}

/** The task ended `failed`, `expired` or `canceled`. */
export class SparkRayTaskFailedError extends SparkRayError {
  readonly task: TaskRecord;
  readonly taskId: string;
  readonly state: string;
  readonly errorCode: string | undefined;
  readonly errorMessage: string | undefined;
  readonly settled: boolean | undefined;
  /** The final charge when `settled` is true; otherwise the reservation. */
  readonly cost: string | undefined;

  constructor(task: TaskRecord) {
    const detail = task.errorMessage ?? task.errorCode;
    super(`task ${task.taskId} ended ${task.state}${detail ? `: ${detail}` : ""}`);
    this.name = "SparkRayTaskFailedError";
    this.task = task;
    this.taskId = task.taskId;
    this.state = task.state;
    this.errorCode = task.errorCode;
    this.errorMessage = task.errorMessage;
    this.settled = task.settled;
    this.cost = task.cost;
  }
}

/** An `error` object arrived inside a stream, or the stream answered with something unexpected. */
export class SparkRayStreamError extends SparkRayError {
  readonly taskId: string | undefined;
  /** Text received before the failure. */
  readonly partialText: string;
  /** The `error` object from the stream, when there was one. */
  readonly detail: unknown;

  constructor(
    message: string,
    options: { taskId?: string | undefined; partialText?: string; detail?: unknown } = {},
  ) {
    super(message);
    this.name = "SparkRayStreamError";
    this.taskId = options.taskId;
    this.partialText = options.partialText ?? "";
    this.detail = options.detail;
  }
}

/** The stream ended without `data: [DONE]`. The request may still be billed; it is never retried. */
export class SparkRayStreamInterruptedError extends SparkRayStreamError {
  constructor(options: { taskId?: string | undefined; partialText?: string; cause?: unknown } = {}) {
    super("the stream ended before [DONE]; the partial text is kept on this error", options);
    this.name = "SparkRayStreamInterruptedError";
    if (options.cause !== undefined) Object.defineProperty(this, "cause", { value: options.cause });
  }
}

export class SparkRayUploadError extends SparkRayError {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "SparkRayUploadError";
    this.status = status;
  }
}

export type WebhookVerificationReason =
  | "body_too_large"
  | "invalid_json"
  | "invalid_payload"
  | "invalid_secret"
  | "missing_signature"
  | "invalid_signature"
  | "invalid_timestamp"
  | "stale_timestamp";

export class SparkRayWebhookVerificationError extends SparkRayError {
  readonly reason: WebhookVerificationReason;

  constructor(reason: WebhookVerificationReason, message: string) {
    super(message);
    this.name = "SparkRayWebhookVerificationError";
    this.reason = reason;
  }
}

/* ---------------------------------------------------------------------------------------------- */

/** Codes and stable messages from the contract, used to pick the most specific class. */
const JOB = {
  insufficientBalance: 40201,
  spendCap: 40202,
  modelNotAllowed: 40301,
  ipNotAllowed: 40302,
  modelUnavailable: 40303,
  emailNotVerified: 40310,
  priceChanged: 40901,
  tooManyActive: 42901,
} as const;

function includes(message: string, fragment: string): boolean {
  return message.toLowerCase().includes(fragment);
}

/** What a 429 says about itself: the account rate limit, or the active-task ceiling. */
export function isConcurrencyLimit(code: unknown, message: string): boolean {
  return code === JOB.tooManyActive || includes(message, "too many active tasks");
}

export interface ClassifyContext {
  /** Set for the quote endpoint, where 503 means pricing is unavailable. */
  quote?: boolean | undefined;
}

/**
 * Build the most specific error class for a status, code and message, falling back to the generic
 * class for the status when nothing more specific matches.
 */
export function createApiError(
  message: string,
  options: SparkRayApiErrorOptions,
  context: ClassifyContext = {},
): SparkRayApiError {
  const { status, code } = options;
  switch (status) {
    case 400:
      return new SparkRayInvalidRequestError(message, options);
    case 401:
      return new SparkRayAuthenticationError(message, options);
    case 402:
      // The code decides; the wording is only a fallback for replies without a specific one.
      if (code === JOB.insufficientBalance || code === "insufficient_balance") {
        return new SparkRayInsufficientBalanceError(message, options);
      }
      if (code === JOB.spendCap || code === "spend_cap_exceeded" || includes(message, "spend cap")) {
        return new SparkRaySpendCapExceededError(message, options);
      }
      if (includes(message, "insufficient balance")) {
        return new SparkRayInsufficientBalanceError(message, options);
      }
      return new SparkRayPaymentRequiredError(message, options);
    case 403: {
      if (code === JOB.emailNotVerified) return new SparkRayEmailNotVerifiedError(message, options);
      // `/v1/tasks` reports 40303 as a plain `forbidden`, so its fixed sentence is recognized too.
      if (code === JOB.modelUnavailable || includes(message, "this model isn't available on this account")) {
        return new SparkRayModelUnavailableError(message, options);
      }
      const kind: PermissionDeniedKind =
        code === JOB.modelNotAllowed || code === "model_not_allowed" || includes(message, "model not allowed")
          ? "model_not_allowed"
          : code === JOB.ipNotAllowed || includes(message, "ip not allowed")
            ? "ip_not_allowed"
            : options.capability !== undefined && options.dialect !== "foreign"
              ? "missing_capability"
              : "forbidden";
      const text =
        kind === "missing_capability"
          ? `this key lacks the ${options.capability} permission (${message})`
          : message;
      return new SparkRayPermissionError(text, { ...options, kind });
    }
    case 404:
      return new SparkRayNotFoundError(message, options);
    case 409:
      if (code === JOB.priceChanged || includes(message, "review the updated price")) {
        return new SparkRayPriceChangedError(message, options);
      }
      if (includes(message, "idempotency key")) {
        return new SparkRayIdempotencyConflictError(message, options);
      }
      return new SparkRayConflictError(message, options);
    case 410:
      return new SparkRayGoneError(message, options);
    case 429:
      return isConcurrencyLimit(code, message)
        ? new SparkRayConcurrencyLimitError(message, options)
        : new SparkRayRateLimitError(message, options);
    default:
      if (status === 503 && (context.quote || includes(message, "pricing is temporarily unavailable"))) {
        return new SparkRayPricingUnavailableError(message, options);
      }
      if (status >= 500) return new SparkRayServerError(message, options);
      return new SparkRayApiError(message, options);
  }
}
