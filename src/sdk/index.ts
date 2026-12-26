export * from "./client.js";
export * from "./errors.js";
export * from "./assets.js";
export * from "./money.js";
export * from "./spend-guard.js";
export * from "./tasks.js";
export type { StreamChunk, TaskStream } from "./stream.js";
export type * from "./types.js";
export {
  batchIdentity,
  batchRowKey,
  compareQuotes,
  quoteBatch,
  type BatchOptions,
  type BatchQuoteItem,
  type BatchQuotePlan,
  type QuoteComparisonItem,
  type RunBatchOptions,
} from "./batch.js";
import type { SparkRayClient } from "./client.js";
import type { RunBatchOptions } from "./batch.js";
import type { QuoteTaskInput, TaskRecord } from "./types.js";

export function runBatch(
  client: SparkRayClient,
  rows: readonly QuoteTaskInput[],
  options: RunBatchOptions,
): Promise<TaskRecord[]> {
  return client.runBatch(rows, options);
}

export function downloadOutputs(
  client: SparkRayClient,
  task: TaskRecord,
  directory: string,
): Promise<string[]> {
  return client.downloadOutputs(task, directory);
}
