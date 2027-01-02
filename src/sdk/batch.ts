import { createHash } from "node:crypto";
import { mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { SparkRayClient } from "./client.js";
import { compareUsd, formatUsdNanos } from "./money.js";
import { SparkRayTaskFailedError, type SparkRayError } from "./errors.js";
import { evaluateQuote, normalizeMaxCost } from "./spend-guard.js";
import { abortError, afterAcceptance, batchFailed, isFirstAnswer } from "./submission.js";
import { collectOutputFiles, isTerminal } from "./tasks.js";
import type {
  BatchRow,
  CreatedTask,
  QuoteTaskInput,
  TaskRecord,
  RequestOptions,
  WaitForTaskOptions,
} from "./types.js";

export interface BatchOptions extends RequestOptions {
  concurrency?: number;
  /** Change this only for a deliberately new batch of the same inputs. */
  batchId?: string;
}

export interface RunBatchOptions extends BatchOptions, Omit<WaitForTaskOptions, "throwOnFailure"> {
  maxTotalCostUsd: string | number;
  onAccepted?: (task: CreatedTask, index: number) => void | Promise<void>;
  /**
   * Create a new paid task for each row whose earlier task already ended `failed`, `expired` or
   * `canceled`. Rows that succeeded or are still running are never created again, and a task that
   * fails during this call is reported, not repeated: one call creates at most one task per row.
   * Default false.
   */
  retryFailed?: boolean | undefined;
}

async function bounded<T>(count: number, limit: number, work: (index: number) => Promise<T>): Promise<T[]> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 64) throw new RangeError("concurrency must be 1–64");
  const results: T[] = [];
  let next = 0;
  let stopped = false;
  async function worker() {
    while (!stopped && next < count) {
      const index = next++;
      try {
        results[index] = await work(index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, count) }, worker));
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  return results;
}

function canonical(_key: string, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function batchIdentity(rows: readonly QuoteTaskInput[], batchId = ""): string {
  return createHash("sha256")
    .update(JSON.stringify([batchId, rows], canonical))
    .digest("hex");
}

export function batchRowKey(identity: string, index: number): string {
  return `batch-${identity}-${index}`;
}

/** The key of a row's nth retry. The first attempt keeps the plain row key. */
function attemptKey(rowKey: string, attempt: number): string {
  return attempt === 0 ? rowKey : `${rowKey}-r${attempt}`;
}

/** Bounds the search for a row's first unused retry key. */
const MAX_ROW_RETRIES = 100;

export interface BatchQuoteItem {
  model: string;
  idempotencyKey: string;
  amountUsd: string;
  worstCaseUsd: string;
}

export interface BatchQuotePlan {
  totalUsd: string;
  worstCaseUsd: string;
  items: BatchQuoteItem[];
}

export type QuoteComparisonItem =
  | { model: string; usdAmount: string; unit: string }
  | { model: string; usdAmount: null; unit: null; error: string };

export async function quoteBatch(
  client: SparkRayClient,
  rows: readonly QuoteTaskInput[],
  options: BatchOptions = {},
): Promise<BatchQuotePlan> {
  if (!rows.length) throw new TypeError("provide at least one batch row");
  const identity = batchIdentity(rows, options.batchId);
  const items = await bounded(rows.length, options.concurrency ?? 4, async (index) => {
    const row = rows[index]!;
    const quote = await client.quoteTask(row, { signal: options.signal });
    const check = evaluateQuote(quote);
    if (quote.maxAmountUsd != null && quote.maxAmountUsd !== "") evaluateQuote({ amountUsd: quote.maxAmountUsd });
    return { ...check, model: row.model, idempotencyKey: batchRowKey(identity, index) };
  });
  return {
    totalUsd: formatUsdNanos(items.reduce((sum, item) => sum + item.amountNanos, 0n)),
    worstCaseUsd: formatUsdNanos(items.reduce((sum, item) => sum + item.worstCaseNanos, 0n)),
    items: items.map(({ model, idempotencyKey, amountUsd, worstCaseUsd }) => ({
      model,
      idempotencyKey,
      amountUsd,
      worstCaseUsd,
    })),
  };
}

/**
 * Quote every row, check the combined worst case, then create and wait for each one.
 *
 * A task that ends `failed`, `expired` or `canceled` affects only its own row. Any other error (a
 * refused or lost create, a failed read, an abort) stops new rows from starting, while rows already
 * accepted are still waited for. When any row did not succeed, this throws that row's own error -
 * the first in input order, or the abort when the caller aborted - with every row on `batchRows`.
 *
 * A row's `status` describes this call only. `refused` means this call created nothing for the row; if
 * an earlier run lost its answer, that run's task may still exist.
 */
export async function runBatch(
  client: SparkRayClient,
  rows: readonly QuoteTaskInput[],
  options: RunBatchOptions,
): Promise<TaskRecord[]> {
  const cap = normalizeMaxCost(options.maxTotalCostUsd);
  if (!cap) throw new TypeError("maxTotalCostUsd is required");
  const snapshot: QuoteTaskInput[] = JSON.parse(JSON.stringify(rows));
  if (
    snapshot.some(
      (row) =>
        !row ||
        typeof row.model !== "string" ||
        !row.model.trim() ||
        (row.input !== undefined && (!row.input || typeof row.input !== "object" || Array.isArray(row.input))),
    )
  )
    throw new TypeError("each row needs a model and an optional input object");
  const plan = await quoteBatch(client, snapshot, options);
  evaluateQuote({ amountUsd: plan.totalUsd, maxAmountUsd: plan.worstCaseUsd }, { maxCostUsd: cap });
  const { signal } = options;
  const report = plan.items.map(
    ({ idempotencyKey }, index): BatchRow => ({ index, status: "not_started", idempotencyKey }),
  );

  async function create(row: BatchRow): Promise<CreatedTask> {
    const { amountUsd, idempotencyKey: rowKey } = plan.items[row.index]!;
    const { model, input } = snapshot[row.index]!;
    for (let attempt = 0; ; attempt += 1) {
      const idempotencyKey = attemptKey(rowKey, attempt);
      row.idempotencyKey = idempotencyKey;
      // An aborted signal stops the create before anything is sent.
      row.status = signal?.aborted ? "not_started" : "unknown";
      const task = await client.createTask({ model, input, expectedCost: amountUsd }, { idempotencyKey, signal });
      row.taskId = task.taskId;
      row.status = "accepted";
      // Only a first answer proves that the task ended in an earlier run. A retried create may be
      // reading back the task that its own first request made.
      const endedBefore = isFirstAnswer(task) && isTerminal(task) && task.state !== "succeeded";
      if (!options.retryFailed || !endedBefore || attempt === MAX_ROW_RETRIES) return task;
      delete row.taskId;
    }
  }

  async function run(row: BatchRow): Promise<void> {
    const created = await create(row);
    try {
      await options.onAccepted?.(created, row.index);
      row.task = await client.waitForTask(created.taskId, { ...options, throwOnFailure: true });
      row.status = "succeeded";
    } catch (error) {
      if (error instanceof SparkRayTaskFailedError) {
        row.task = error.task;
        row.status = "failed";
      }
      throw afterAcceptance(error, { taskId: created.taskId, idempotencyKey: row.idempotencyKey }, signal);
    }
  }

  const stoppedRows: BatchRow[] = [];
  let next = 0;
  let halted = false;
  async function worker(): Promise<void> {
    while (!halted && next < report.length) {
      const row = report[next++]!;
      try {
        await run(row);
      } catch (error) {
        row.error = error;
        stoppedRows.push(row);
        if (row.status === "unknown" && error instanceof Error) {
          const { taskId, outcomeUnknown } = error as SparkRayError;
          if (taskId !== undefined) Object.assign(row, { taskId, status: "accepted" });
          else if (outcomeUnknown === false) row.status = "refused";
        }
        if (row.status !== "failed") halted = true;
      }
    }
  }
  // quoteBatch has already checked the concurrency limit.
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 4, report.length) }, worker));

  if (stoppedRows.length === 0) return report.map((row) => row.task!);
  stoppedRows.sort((a, b) => a.index - b.index);
  // A caller that aborted must still be able to tell, whatever else went wrong.
  const canceled = stoppedRows.find(
    ({ error }) => signal?.aborted && (error === signal.reason || (error as Error | undefined)?.cause === signal.reason),
  );
  const first = canceled ?? stoppedRows[0]!;
  first.error = batchFailed(first.error, report, signal);
  throw first.error;
}

export async function compareQuotes(
  client: SparkRayClient,
  models: string[],
  input: Record<string, unknown>,
  options: RequestOptions = {},
): Promise<QuoteComparisonItem[]> {
  if (models.length < 2) throw new RangeError("provide at least two models");
  const results = await bounded(models.length, 8, async (index) => {
    const model = models[index]!;
    try {
      const quote = await client.quoteTask({ model, input }, options);
      return { model, usdAmount: evaluateQuote(quote).amountUsd, unit: quote.unit ?? "" };
    } catch {
      if (options.signal?.aborted) throw abortError(options.signal);
      return { model, usdAmount: null, unit: null, error: "No usable USD quote for this input" };
    }
  });
  return results.sort((a, b) =>
    a.usdAmount === null
      ? Number(b.usdAmount !== null)
      : b.usdAmount === null
        ? -1
        : compareUsd(a.usdAmount, b.usdAmount),
  );
}

export async function downloadOutputs(
  client: SparkRayClient,
  task: TaskRecord,
  directory: string,
  transport: typeof fetch = fetch,
): Promise<string[]> {
  await mkdir(directory, { recursive: true });
  const paths: string[] = [];
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(-100);
  const files = collectOutputFiles(task.output);
  const direct = (task.output as { url?: unknown } | undefined)?.url;
  if (!files.length && typeof direct === "string") files.push({ url: direct });
  try {
    for (const [index, file] of files.entries()) {
      if (file.pending || file.unavailable) continue;
      const ticket = file.key ? await client.createDownloadUrl(task.taskId, file.key) : undefined;
      const link = ticket?.url ?? file.url ?? "";
      if (!URL.canParse(link)) throw new Error("invalid output URL");
      const url = new URL(link);
      if (url.protocol !== "https:" || url.username || url.password)
        throw new Error("expected an HTTPS download URL");
      const name = safe((ticket?.key || url.pathname).split("/").pop() || "output");
      const path = join(directory, `${safe(task.taskId)}-${index + 1}-${name}`);
      const handle = await open(path, "wx", 0o600);
      try {
        const response = await transport(url.href, { redirect: "error" });
        if (!response.ok || !response.body) throw new Error(`download failed (HTTP ${response.status})`);
        await pipeline(response.body as import("node:stream/web").ReadableStream, handle.createWriteStream());
        paths.push(path);
      } catch (error) {
        await unlink(path);
        throw error;
      } finally {
        await handle.close();
      }
    }
    return paths;
  } catch (error) {
    // Roll back only this invocation's exclusive creations so a failed multi-file download can resume.
    await Promise.allSettled(paths.map((path) => unlink(path)));
    throw error;
  }
}
