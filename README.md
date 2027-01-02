# SparkRay TypeScript SDK (`@sparkray/sdk`)

The official TypeScript / JavaScript client for the [SparkRay](https://sparkray.ai) API: image, video,
audio and text models behind one key, priced in US dollars, pay as you go.

It gives your Node.js code a typed client that quotes before it spends, retries safely without
creating a task twice, waits for results, uploads files, streams text, and verifies webhook
signatures. Keep it on a server: your API key must never reach a browser or mobile app.

- Node.js 22.13 or later, ES modules only (`import`, not `require`).
- Every amount is a decimal USD string such as `"0.050000000"`; the SDK compares amounts exactly,
  never with floating point.

## Install

The package is not on the npm registry yet. Install it from the source repository:

```bash
git clone https://github.com/sparkray-ai/sparkray-sdk.git
cd sparkray-sdk
npm ci
npm run build
```

Then, in your own project (a folder with `"type": "module"` in `package.json`, or use `.mjs` files):

```bash
npm install /path/to/sparkray-sdk
```

After the first registry release, `npm install @sparkray/sdk` will work as well.

Create a key in the [SparkRay console](https://sparkray.ai/console/keys) (it starts with `sk-sr-`) and
put it in the environment, never in source code:

```bash
export SPARKRAY_API_KEY="sk-sr-..."
```

The examples below are in [`examples/`](examples) and run from a fresh clone with only
`SPARKRAY_API_KEY` set. The first two cost nothing.

## 1. Check the connection (free, read-only)

Listing model IDs needs no key permission, costs nothing and changes nothing:

<!-- from examples/check-connection.mjs -->
```js
import { SparkRayClient } from "@sparkray/sdk";

const client = new SparkRayClient(); // reads SPARKRAY_API_KEY
const models = await client.listModelIds();

console.log(`Connected. ${models.data.length} models are available to this key.`);
for (const model of models.data.slice(0, 10)) console.log(`  ${model.id}`);
```

```bash
node examples/check-connection.mjs
```

Pick a model ID from that list for the next steps. `client.getModel(id)` returns its input schema and
pricing detail.

## 2. Get a quote (free)

A quote tells you what one exact request would reserve. It reserves nothing, creates nothing, and is
an estimate, not a locked price:

<!-- from examples/quote.mjs -->
```js
import { SparkRayClient, evaluateQuote } from "@sparkray/sdk";

const [model, inputJson = "{}"] = process.argv.slice(2);
if (!model) throw new Error("usage: node examples/quote.mjs <model-id> [input-json]");

const client = new SparkRayClient();
const quote = await client.quoteTask({ model, input: JSON.parse(inputJson) });
const check = evaluateQuote(quote); // throws SparkRayQuoteUnusableError when there is no usable price

console.log(`Estimated: ${check.amountUsd} USD (${quote.quantity} ${quote.unit})`);
console.log(`Worst case: ${check.worstCaseUsd} USD`);
console.log("This is an estimate, not a locked price. Nothing was created.");
```

```bash
node examples/quote.mjs <model-id> '{"prompt":"a lighthouse at dusk"}'
```

`evaluateQuote` fails closed: a quote without a positive `amountUsd` raises
`SparkRayQuoteUnusableError` instead of being read as zero. Some models also return `maxAmountUsd`
(a worst case); the check uses the larger of the two.

## 3. Run a task (paid, explicit)

`client.run()` quotes, checks the worst case against your ceiling, creates the task with
`expectedCost` set to the quoted amount, and waits for the result. The example only quotes unless you
add `--yes`:

```bash
node examples/run-guarded.mjs <model-id> '{"prompt":"a lighthouse at dusk"}' --max-cost 0.50        # quote only
node examples/run-guarded.mjs <model-id> '{"prompt":"a lighthouse at dusk"}' --max-cost 0.50 --yes  # paid
```

<!-- from examples/run-guarded.mjs -->
```js
  const task = await client.run(request, {
    maxCostUsd, // quote first; refuse if the worst case is above this
    onAccepted: (accepted) => console.log(`Accepted ${accepted.taskId} (key ${accepted.idempotencyKey})`),
  });
  console.log(`${task.taskId} ${task.state}; cost ${task.cost} USD${task.settled ? "" : " (reserved, not settled yet)"}`);
  for (const file of collectOutputFiles(task.output)) console.log(`  output ${file.key ?? ""} ${file.mime ?? ""}`);
```

What happens on the way:

1. `quoteTask` (free). If the quote fails or has no usable price, nothing is created.
2. If the worst case is above `maxCostUsd`, `SparkRayBudgetExceededError`; nothing is created.
3. An optional `confirm({ quote, check })` callback runs; only a literal `true` continues.
4. `POST /v1/tasks` with `expectedCost` and an `Idempotency-Key`. If the server would now reserve
   more, it refuses with 409 and the SDK raises `SparkRayPriceChangedError`. It never resubmits at a
   higher price.
5. Polling `GET /v1/tasks/{id}` until the task is terminal.

To create without waiting, use `client.createGuardedTask(request, { maxCostUsd })`, then
`client.waitForTask(taskId)` later. `client.createTask()` is the unguarded paid call: it sends no
quote, so only use it when you pass your own `expectedCost`.

## 4. Read the result

A finished task is a `TaskRecord`:

- `state`: `queued`, `running`, `succeeded`, `failed`, `expired` or `canceled`.
- `cost` is the amount reserved while `settled` is `false`, and the final charge once `settled` is
  `true`.
- `output` is model-specific JSON. `collectOutputFiles(task.output)` reads it without assuming one
  shape and returns `{ key, url, mime, … }` entries.
- Output URLs are short-lived. Never store or log them; get a fresh one with
  `client.createDownloadUrl(taskId, key)`. "Terminal" and "downloadable" are different facts:
  `contentState` is `present`, `expired` or `purged`.

`client.getTask(id)`, `client.listTasks({ state, model, from, to, limit, cursor })` and
`client.listAllTasks()` (follows the cursor for you) read your history. A key only sees the tasks it
created; another key's task ID answers 404. `client.purgeTask(id)` permanently removes a settled
task's inputs and outputs; billing records stay. There is no cancel: an accepted task runs to the end.

## 5. Errors and retries

Every error extends `SparkRayError`. API errors (`SparkRayApiError`) expose `status`, `code`, `type`,
`message`, `reason` and `requestId` whichever response format answered; quote the `requestId` when
you contact support. From the example:

<!-- from examples/run-guarded.mjs -->
```js
} catch (error) {
  if (error instanceof SparkRayWaitTimeoutError) {
    console.error(`${error.taskId} is still running. Resume with client.waitForTask(); do not resubmit.`);
  } else if (error instanceof SparkRayTaskFailedError) {
    console.error(`${error.taskId} ended ${error.state}: ${error.errorCode ?? ""} ${error.errorMessage ?? ""}`);
  } else if (error instanceof SparkRayPriceChangedError) {
    console.error("The price went up after the quote. Nothing was created; quote again before retrying.");
  } else {
    throw error; // includes SparkRayBudgetExceededError and SparkRayQuoteUnusableError: nothing was created
  }
  process.exitCode = 1;
```

| Class | Meaning |
| --- | --- |
| `SparkRayAuthenticationError` (401) | The key is missing, wrong, revoked or expired. |
| `SparkRayPermissionError` (403) | `kind` is `model_not_allowed`, `ip_not_allowed`, `missing_capability` (the message names the permission) or `forbidden`. Topping up does not help. |
| `SparkRayEmailNotVerifiedError` (403) | Verify the account's email address. A `SparkRayPermissionError`, but the key is not the cause. |
| `SparkRayModelUnavailableError` (403) | The account cannot use this model. A `SparkRayPermissionError`, but the key is not the cause. |
| `SparkRayInsufficientBalanceError`, `SparkRaySpendCapExceededError` (402) | Nothing was created. Add funds or raise the cap. |
| `SparkRayPriceChangedError` (409) | The reservation would exceed `expectedCost`. Nothing was created. Quote again. |
| `SparkRayIdempotencyConflictError` (409) | The idempotency key was used for a different request. Use a new key. |
| `SparkRayRateLimitError` (429) | Back off; `retryAfterSeconds` is set when the server sent `Retry-After`. |
| `SparkRayConcurrencyLimitError` (429) | Too many active tasks. Wait for one to finish. |
| `SparkRayPricingUnavailableError` (503) | Pricing is temporarily unavailable. From a quote, nothing was created; from a create, check `outcomeUnknown` (below). |
| `SparkRayNotFoundError` (404), `SparkRayGoneError` (410), `SparkRayServerError` (5xx) | As named. |
| `SparkRayQuoteUnusableError`, `SparkRayBudgetExceededError`, `SparkRaySpendDeclinedError` | Raised locally by the spend guard. Nothing was created. |
| `SparkRayWaitTimeoutError` | The local wait ended; `taskId` is set. The task keeps running and is billed normally. Resume polling; do not resubmit. |
| `SparkRayTaskFailedError` | The task ended `failed`, `expired` or `canceled`; see `errorCode`, `errorMessage`, `settled`, `cost`. |
| `SparkRayTransportError`, `SparkRayTimeoutError` | The request did not complete. |

### Recover a task instead of paying twice

Every error also says what is known about the paid task:

- `taskId` is set: the task exists and is billed normally. Wait for it with `client.waitForTask()`.
  `run()` sets it on everything it throws after acceptance, including a 401, a lost connection, an
  abort, or an error from your own callback.
- `outcomeUnknown` is `true`: the create was sent and its answer was lost. Send the same request
  again, unchanged, with `error.idempotencyKey`. The message names the `expectedCost` to repeat.
- `outcomeUnknown` is `false`: this call created nothing. It does not cover earlier calls with the same
  key. If one of those was `true`, its task may still exist, even if sending it again is now refused
  with a 401 or 429. Keep that key and that request until you get the task back.

```js
try {
  return await client.run(request, { maxCostUsd, signal });
} catch (error) {
  const ended = error instanceof SparkRayTaskFailedError;
  if (!error.taskId || ended || signal?.aborted) throw error; // after an abort, keep error.taskId for later
  return client.waitForTask(error.taskId, { signal, throwOnFailure: true });
}
```

An abort is still an `AbortError`. It arrives as a copy that carries the task, with your
`signal.reason` as its `cause`. If you abort with something that is not an `Error`, such as
`abort("stop")`, you get a `SparkRayTransportError` with that value as its `cause`.

`enhancePrompt()` also sets `idempotencyKey` and `outcomeUnknown`. Sending the same request again with
that key returns a finished rewrite without a second charge. A 409 means the first one is still running
or failed without a charge, so `outcomeUnknown` stays `true`; after a failure, use a new key. A rewrite
can take longer than other requests, so its default timeout is 50 seconds instead of 30. Your own
`timeoutMs` applies to both.

Automatic retries (default 2, exponential backoff with jitter from 0.5 s up to 8 s, `Retry-After`
honored up to 60 s):

- Reads, quotes and purges are retried on network errors, 429 and 5xx.
- Every create and retry sends an `Idempotency-Key` (generated if you do not pass one) and reuses
  that same key for its automatic retries, so a lost response never creates a second task. The key
  is returned as `idempotencyKey`, on the result or on the error; to recover after a crash, call
  again with the same key and the same request. The server returns the original task.
- 400, 401, 402, 403, 404 and 409 are never retried, nor is "too many active tasks".
- Streams are never retried: a retry would be a second paid request.

`errorCode: "review_pending"` on a task that is not terminal means the submission is being verified.
It is not a failure: keep the ID and keep polling (`isReviewPending(task)` tells you).

## 6. Webhooks

Pass `webhookUrl` (public HTTPS) when you create a task to receive `task.succeeded` or `task.failed`
(which also covers `expired` and `canceled`; read `state`). Verify every delivery against the raw
body before parsing it:

<!-- from examples/webhook-server.mjs -->
```js
  try {
    const { event, deliveryId } = verifyWebhookRequest({ headers: req.headers, rawBody: Buffer.concat(chunks), secret });
    res.writeHead(204).end(); // answer fast
    if (deliveryId && seen.has(deliveryId)) return; // a redelivery
    if (deliveryId) seen.add(deliveryId);
    if (event.event === "webhook.test") console.log("test event received");
    else if (event.event === "billing.low_balance") console.log(`balance is ${event.balanceUsd} USD`);
    else if (event.event === "budget.threshold") console.log(`${event.threshold}% of a ${event.period} cap is used`);
    else console.log(`${event.event} ${event.taskId} ${event.state}`); // then re-read GET /v1/tasks/{id}
```

- The signature is `X-SparkRay-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`. During a
  secret rotation `X-SparkRay-Previous-Signature` is also sent; either may match. You can pass several
  secrets as an array.
- An endpoint can also subscribe to `billing.low_balance` and `budget.threshold`. In TypeScript, call
  `verifyWebhookRequest<AnyWebhookEvent>(...)` to get their types. Without it the result is typed as a
  task or test event, as before. Any other event is rejected.
- Timestamps more than 300 seconds away are rejected (`toleranceSeconds` to change it).
- Answer 2xx quickly, dedupe on the delivery ID, and treat the webhook as a hint: re-read
  `client.getTask(taskId)` for the authoritative record. A redelivery never re-runs or re-bills a task.

`verifyWebhook({ rawBody, secret, timestamp, signature, previousSignature })` does the same with
header values you read yourself. Both are also available from `@sparkray/sdk/webhooks`.

## Spend safety in one place

- Quote first; `run()` and `createGuardedTask()` always do, and refuse to create when the quote is
  unusable, the worst case is above `maxCostUsd`, or `confirm` does not return `true`.
- The quoted `amountUsd` is sent as `expectedCost`, so the server refuses a higher reservation.
- Money is compared as integer nano-dollars (`parseUsdNanos`, `compareUsd`), never as floats.
- Keep the paid step separate from the quote step in your own code, and do not run it by default.
- Set a spend cap on the key in the console as a second line of defense.

## More of the client

| Method | What it does | Paid |
| --- | --- | --- |
| `listModelIds()` | `GET /v1/models`: model IDs only | No |
| `listModels(options)` / `getModel(id)` | Catalog with prices; one model's schema and pricing | No |
| `getBalance()` | `{ balance, available, held, currency }` (needs `read_balance`) | No |
| `getUsage({ from, to, model, state, origin })` | Spend and calls per day, model, origin and key (needs `read_usage`) | No |
| `quoteTask({ model, input })` | Price estimate | No |
| `run`, `createGuardedTask`, `createTask` | Create a task (see above) | Yes |
| `retryTask(taskId, { expectedCost })` | A new task from a failed task's retained request | Yes |
| `getTask`, `listTasks`, `listAllTasks`, `waitForTask` | Read tasks | No |
| `purgeTask(taskId)` | Remove a settled task's inputs and outputs | No |
| `streamTask({ model, input })` | Stream a text model (`for await` over chunks; `stream.text`) | Yes |
| `uploadFile(path)`, `uploadBytes`, `uploadBase64` | Temporary upload; use the returned `uri` (`sparkray://f/…`) in `input` | No |
| `importFile({ url })` | Import a file from a direct public URL | No |
| `createDownloadUrl(taskId, key)` | Fresh short-lived link for one output | No |
| `getAssetsUsage()` / `listAssetEntities({ kind: "character", cursor })` / `getAssetEntity(id)` | Storage quota, Cast pages and ordered reference assets | No |
| `getPromptEnhanceOffer()` | Read availability and the maximum USD reservation without sending a prompt | No |
| `enhancePrompt({ prompt, taskType, approach, look }, { idempotencyKey })` | Rewrite only. Confirm the offer first and check `costUsd` and `settled` on return | Yes |
| `assets.create`, `assets.list`, `assets.get`, `assets.update`, `assets.delete`, `assets.uploadFile` | Long-lived asset library; reference assets as `sparkray://a/…` | No |

Client options: `apiKey`, `apiBaseUrl`, `timeoutMs`, `maxRetries`, `retryBaseDelayMs`,
`maxRetryDelayMs`, `maxRetryAfterMs`, `fetch`, `generateIdempotencyKey`, `onResponse`. Text models are
also reachable through the OpenAI-compatible endpoints under `https://api.sparkray.ai/v1` with any
client that lets you set the base URL.

The package also ships the OpenAPI contract (`contracts/openapi.yaml`, read it with
`readOpenApiContract()`) and its generated types (`@sparkray/sdk/openapi`).

## Troubleshooting

- **`SPARKRAY_API_KEY is required`**: the variable is not set in the process running `node`. Export it
  again in that terminal, or start with `node --env-file=.env` (and keep `.env` out of git).
- **`SparkRayAuthenticationError`**: the key is wrong, revoked or expired. Create a new one.
- **`SparkRayPermissionError` with `missing_capability`**: the key lacks the named permission. Edit the
  key in the console.
- **`Cannot use import statement outside a module`**: add `"type": "module"` to `package.json` or
  name the file `.mjs`.
- **`SparkRayWaitTimeoutError`**: the task is still running. Call `client.waitForTask(error.taskId)`;
  do not create it again.
- **A download link stopped working**: links are short-lived. Call `createDownloadUrl` again.
- **`network request failed` while `curl` works**: Node.js `fetch` ignores `HTTPS_PROXY` unless the
  process starts with `NODE_USE_ENV_PROXY=1`; the error names the variable it did not use. Or pass a
  proxy-aware `fetch` in the client options.
- **A reply that "was not a SparkRay response"**: something between you and the API (a proxy, gateway
  or CDN edge) answered instead. The error quotes what it said.

## Development

```bash
npm ci
npm run typecheck
npm test        # builds, then runs the offline test suite
```

Tests never call the real API. See [CHANGELOG.md](CHANGELOG.md) for changes and
[SECURITY.md](SECURITY.md) to report a vulnerability. Documentation: https://sparkray.ai/docs/sdk.

## Local batches and downloads

`await client.runBatch([{ model, input }], { maxTotalCostUsd: "1.25", concurrency: 4 })`
quotes all rows and checks their combined worst case before creating anything. It returns
successful tasks in input order. Persist IDs with `onAccepted(task, index)` for recovery.

A task that fails affects only its own row; the others still run. A refused or lost create, or an
abort, stops new rows from starting. When any row did not succeed, `runBatch` throws the first such
row's error, and `error.batchRows` lists every row with its `status`, `taskId`, `idempotencyKey` and,
once finished, its `task`:

```js
const done = error.batchRows.filter((row) => row.status === "succeeded").map((row) => row.task);
```

Running the same batch again returns the rows that already succeeded without paying for them again. If
a price has changed since, the server refuses the repeated create (409) and creates nothing.
Add `retryFailed: true` to also create a new paid task for each row that had failed in an earlier run.
One call creates at most one task per row.

A row's `status` is about this call. `refused` means this call created nothing for it; if an earlier run
reported the row as `unknown`, that task may still exist, so do not change the row yet.

The ordered rows and optional `batchId` determine the keys, so changing any row gives every row
a new key and pays for all of them again. To fix one row, run that row as its own batch. Change the
ID only for a new paid batch. Use `await client.downloadOutputs(task, "./out")` for available files.
This streams into new private files and returns their paths. Existing files are never replaced.
