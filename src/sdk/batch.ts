import { createHash } from "node:crypto";
import { mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { SparkRayClient } from "./client.js";
import { compareUsd, formatUsdNanos } from "./money.js";
import { evaluateQuote, normalizeMaxCost } from "./spend-guard.js";
import { collectOutputFiles } from "./tasks.js";
import type { CreatedTask, QuoteTaskInput, TaskRecord, RequestOptions, WaitForTaskOptions } from "./types.js";

export interface BatchOptions extends RequestOptions {
  concurrency?: number;
  /** Change this only for a deliberately new batch of the same inputs. */
  batchId?: string;
}

export interface RunBatchOptions extends BatchOptions, Omit<WaitForTaskOptions, "throwOnFailure"> {
  maxTotalCostUsd: string | number;
  onAccepted?: (task: CreatedTask, index: number) => void | Promise<void>;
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
  return bounded(snapshot.length, options.concurrency ?? 4, async (index) => {
    const { amountUsd, idempotencyKey } = plan.items[index]!;
    const { model, input } = snapshot[index]!;
    const task = await client.createTask(
      { model, input, expectedCost: amountUsd },
      { idempotencyKey, signal: options.signal },
    );
    await options.onAccepted?.(task, index);
    return client.waitForTask(task.taskId, { ...options, throwOnFailure: true });
  });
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
      options.signal?.throwIfAborted();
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
