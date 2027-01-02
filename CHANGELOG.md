# Changelog

## Unreleased

### Added

- Errors say how to recover a paid task. `taskId` and `idempotencyKey` are set on everything `run()`
  throws after the task was accepted (401, 403, lost connection, timeout, abort, unreadable response,
  failed task, an error from your callback). A failed `createTask()` or `retryTask()` carries the key
  it sent, including a generated one, and `outcomeUnknown`: `true` when this call may have made the
  task, `false` when it did not. Earlier calls with the same key are not covered.
- A failed `enhancePrompt()` carries the same two fields, and its message says how the key behaves. A
  409 counts as unknown, because the first rewrite may still be running.
- `verifyWebhook()` and `verifyWebhookRequest()` accept `billing.low_balance` and `budget.threshold`,
  with the types `WebhookLowBalanceEvent`, `WebhookBudgetThresholdEvent`, `WebhookBillingEvent` and
  `AnyWebhookEvent`, and `WEBHOOK_BILLING_EVENTS`. Other unknown events are still rejected.
- `runBatch()` reports every row on the error it throws (`batchRows`) and takes `retryFailed` to create
  a new paid task for each row that had failed in an earlier run, at most one per row and call. Off by
  default.
- `SparkRayEmailNotVerifiedError` and `SparkRayModelUnavailableError`, both `SparkRayPermissionError`.

### Changed

- `runBatch()` keeps going when a row's task fails; before, one failed row stopped the batch for good.
  It still throws at the end, and row keys are unchanged.
- An abort or a callback error thrown by `run()` or `runBatch()`, or by `createTask()` or `retryTask()`
  once the request was sent, is now a copy of the same class with your original error as its `cause`.
  Check `error.name`, `instanceof` or `signal.aborted` rather than `error === signal.reason`.
- Aborting with a value that is not an `Error` always throws a `SparkRayTransportError` with that value
  as its `cause`. Before, some calls threw the bare value, which could not carry a task ID. The same goes
  for a `runBatch()` callback that throws such a value.
- `enhancePrompt()` waits up to 50 seconds by default instead of 30, the longest the server can take.
  `timeoutMs` on the client still overrides it.
- The default TypeScript type of a verified webhook is still a task or test event, so existing handlers
  compile unchanged. Pass `AnyWebhookEvent` as the type argument if your endpoint subscribes to the
  billing events.

### Fixed

- A 402 with the code `insufficient_balance` is a `SparkRayInsufficientBalanceError` whatever its
  message says.
- A 403 for an unverified email or for a model the account cannot use no longer says that the key
  lacks a permission.

## 0.2.1 — 2026-12-26

### Changed

- Hardened `waitForTask()` polling: disabled nested `getTask()` retries inside the wait loop, raised the default progressive backoff cap from 5 s to 20 s with post-clamp ±25% jitter, honored `Retry-After` (delta-seconds and HTTP-date) with +0..25% positive jitter, and supported `X-SparkRay-Poll-After-Ms` server hints (500 ms–30 s) when caller intervals are not explicitly set.

### Fixed

- Preserved `retryAfterSeconds` on non-JSON gateway 429/503 errors and guarded `Retry-After` / `X-SparkRay-Poll-After-Ms` parsing against numeric overflow.
- Ensured explicit `intervalMs` / `maxIntervalMs` options take precedence over server poll hints.

## 0.2.0 — 2026-12-21

### Added

- `getAssetsUsage`, `listAssetEntities`, `getAssetEntity`, `getPromptEnhanceOffer` and paid `enhancePrompt`.
- Spend guard: `createGuardedTask()` and `evaluateQuote()`. A task is created only after a usable
  quote (positive `amountUsd`), within `maxCostUsd` (worst case includes `maxAmountUsd`) and an
  optional `confirm` callback; the quoted amount is sent as `expectedCost`. `isUsableQuote()`,
  `normalizeMaxCost()`.
- Exact money helpers on integer nano-dollars: `parseUsdNanos()`, `formatUsdNanos()`, `compareUsd()`.
- Typed errors for both response formats, all extending `SparkRayError`: authentication, permission
  (`kind`: model not allowed, IP not allowed, missing capability), insufficient balance, spend cap,
  price changed, idempotency conflict, conflict, not found, gone, rate limit, concurrency limit, server,
  pricing unavailable, plus client-side quote unusable, budget exceeded, spend declined, wait timeout,
  task failed, stream and stream interrupted. Every API error exposes `status`, `code`, `type`,
  `message`, `reason` and `requestId`.
- `listModelIds()` (`GET /v1/models`), `listAllTasks()` (follows the cursor), `streamTask()`
  (`POST /api/v1/jobs/stream`), `importFile()`, `createUploadUrl()`, `retryTask()` `expectedCost`.
- `collectOutputFiles()`, `isReviewPending()`, `TERMINAL_TASK_STATES`.
- `verifyWebhookRequest()`, `WEBHOOK_EVENTS`, `WEBHOOK_HEADERS`, webhook event types.
- Runnable examples in `examples/`, exercised by the test suite.

### Changed

- Task create, read, list and purge use the unified endpoints `/v1/tasks…`. `createTask()` returns a
  normalized `CreatedTask` that includes the `idempotencyKey` it sent; `listTasks()` returns
  `{ items, hasMore, nextCursor }`.
- Every create and retry sends an `Idempotency-Key` (generated when not given) and reuses it for
  automatic retries. Retries follow one bounded policy (default 2, backoff 0.5–8 s, `Retry-After`
  honored up to 60 s); 402/403/404/409 and "too many active tasks" are never retried, streams never.
- `run()` quotes first and fails closed, and raises `SparkRayTaskFailedError` for a failed task.
- `waitForTask()` defaults to the task's `deadlineAt` plus 60 s, backs off from 2 s to 5 s, retries
  transient poll errors and treats `review_pending` as in progress.
- `quoteTask()` sends only `model` and `input`; `TaskQuote` has the real quote fields.
- Webhook verification follows the v1 scheme: `X-SparkRay-Signature: v1=<hex>` over
  `"<timestamp>.<raw body>"`, the previous-signature header, a timestamp tolerance and constant-time
  comparison. `computeWebhookSignature(timestamp, rawBody, secret)` lost its task ID argument.
- `DEFAULT_API_BASE_URL` is the origin `https://api.sparkray.ai`; a trailing `/api/v1` or `/v1` is
  still accepted.
- `Balance` is `{ balance, available, held, currency }`. Asset types follow the contract; asset names
  allow 120 characters; `assets.update()` accepts `tags`.
- The bundled `contracts/openapi.yaml` and the generated `@sparkray/sdk/openapi` types follow the
  current contract.
- `ASSET_ERROR_REASONS` / `isAssetErrorReason` are now `ERROR_REASONS` / `isKnownErrorReason` with
  the contract's reasons; the old names remain as deprecated aliases, as do `TaskOutputAsset` and
  `TaskListItem`.

### Removed

- Quote IDs and locked quotes: `CreateTaskInput.quoteId` and the quote fields `quoteId`,
  `estimatedCost`, `maxCharge` and `expiresAt`.
- `waitSeconds` and `retentionSeconds` create options.
- `assets.characters` (`/api/v1/assets/entities…`), `assets.usage()` (`/api/v1/assets/usage`), the
  asset `url` source, and the `index`, `collectionId`, `entityId`, `cursor` and `limit` asset options.
- Webhook `payloadVersion`, `WebhookPayload` and `WebhookPayloadVersion`.
- Funding, transcript and asset-plan types that are not in the contract.

### Fixed

- A missing, empty, malformed or zero quote amount can no longer be treated as a price.
- A JSON error before a stream starts becomes a typed error; an `error` inside the stream and an end
  without `[DONE]` raise stream errors that keep the partial text and task ID.
- A 403 for a missing key permission names the permission instead of suggesting a top-up.

## 0.1.0 - 2026-12-09

- Initial public release of `@sparkray/sdk`.
- Typed `SparkRayClient` covering model catalog, USD quoting, async task creation/polling, direct file uploads, asset library management, balance & usage reporting, and service status probes.
- OpenAI-compatible wire support and HMAC-SHA256 webhook signature verification (`@sparkray/sdk/webhooks`).
- Bundled OpenAPI contract and generated TypeScript definitions (`@sparkray/sdk/openapi`).
