import { SparkRayApiError } from "./errors.js";
import type {
  CreatedTask,
  OutputFile,
  TaskList,
  TaskRecord,
  TaskRetention,
  TaskState,
} from "./types.js";

/** The four states a task never leaves. */
export const TERMINAL_TASK_STATES: readonly TaskState[] = ["succeeded", "failed", "expired", "canceled"];

const TASK_STATES: readonly string[] = ["queued", "running", ...TERMINAL_TASK_STATES];

/** `errorCode` of a task whose submission is being verified. Not a failure: keep polling. */
export const REVIEW_PENDING = "review_pending";

/** Whether the task reached `succeeded`, `failed`, `expired` or `canceled`. */
export function isTerminal(task: { state?: string | undefined }): boolean {
  return typeof task.state === "string" && (TERMINAL_TASK_STATES as readonly string[]).includes(task.state);
}

/**
 * Whether the submission is being verified (`errorCode: "review_pending"` on a task that is not
 * terminal). The task exists: keep its ID and keep polling - never resubmit.
 */
export function isReviewPending(task: { state?: string | undefined; errorCode?: string | undefined }): boolean {
  return task.errorCode === REVIEW_PENDING && !isTerminal(task);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** A successful reply that does not carry what the contract promises. */
function malformed(what: string): SparkRayApiError {
  return new SparkRayApiError(`the API answered with a malformed ${what}`, { status: 200 });
}

function taskState(value: unknown, what: string): TaskState {
  if (typeof value !== "string" || !TASK_STATES.includes(value)) throw malformed(what);
  return value as TaskState;
}

function retention(value: unknown): TaskRetention | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const result: TaskRetention = {};
  const outputsExpireAt = optionalString(record.outputsExpireAt);
  const promptsExpireAt = optionalString(record.promptsExpireAt);
  const source = optionalString(record.source);
  if (outputsExpireAt !== undefined) result.outputsExpireAt = outputsExpireAt;
  if (promptsExpireAt !== undefined) result.promptsExpireAt = promptsExpireAt;
  if (source !== undefined) result.source = source;
  return result;
}

/**
 * Normalize one task record, whichever surface answered. Unknown fields are dropped; a record
 * without a task ID or with an unknown state is refused rather than guessed at.
 */
export function normalizeTaskRecord(raw: unknown): TaskRecord {
  const record = asRecord(raw);
  if (!record) throw malformed("task record");
  const taskId = optionalString(record.taskId) ?? optionalString(record.id);
  if (!taskId) throw malformed("task record");
  const task: TaskRecord = {
    taskId,
    model: optionalString(record.model) ?? "",
    state: taskState(record.state, "task record"),
  };
  for (const field of [
    "cost",
    "createdAt",
    "deadlineAt",
    "completedAt",
    "errorCode",
    "errorMessage",
    "sourceTaskId",
    "purgedAt",
    "contentRemovedBy",
  ] as const) {
    const value = optionalString(record[field]);
    if (value !== undefined) task[field] = value;
  }
  if (typeof record.settled === "boolean") task.settled = record.settled;
  if (record.contentState === "present" || record.contentState === "expired" || record.contentState === "purged") {
    task.contentState = record.contentState;
  }
  const kept = retention(record.retention);
  if (kept !== undefined) task.retention = kept;
  const input = asRecord(record.input);
  if (input !== undefined) task.input = input;
  if (record.output !== undefined && record.output !== null) task.output = record.output;
  return task;
}

/**
 * Normalize a task list page. Accepts the unified shape (`{object:"list", data, has_more,
 * next_cursor}`) and the job-surface shape (`{items, hasMore, nextCursor}`).
 */
export function normalizeTaskList(raw: unknown): TaskList {
  const record = asRecord(raw);
  if (!record) throw malformed("task list");
  const rows = Array.isArray(record.data) ? record.data : Array.isArray(record.items) ? record.items : undefined;
  if (!rows) throw malformed("task list");
  const hasMore = record.has_more ?? record.hasMore;
  const nextCursor = optionalString(record.next_cursor) ?? optionalString(record.nextCursor);
  return {
    items: rows.map((row) => normalizeTaskRecord(row)),
    hasMore: hasMore === true,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * Normalize an accepted create or retry: the unified 202 body (top-level `taskId`), or the job
 * surface's `data` (`{taskId, state, estimatedCost, pendingVerification?}` / retry's
 * `{taskId, sourceTaskId, state, estimatedCost}`).
 */
export function normalizeCreatedTask(
  raw: unknown,
  context: { idempotencyKey: string; requestId?: string | undefined; model?: string | undefined },
): CreatedTask {
  const record = asRecord(raw);
  if (!record) throw malformed("task acceptance");
  const taskId = optionalString(record.taskId) ?? optionalString(record.id);
  if (!taskId) throw malformed("task acceptance");
  const errorCode = optionalString(record.errorCode);
  const state = taskState(record.state, "task acceptance");
  const created: CreatedTask = {
    taskId,
    state,
    pendingVerification: record.pendingVerification === true || (errorCode === REVIEW_PENDING && !isTerminal({ state })),
    idempotencyKey: context.idempotencyKey,
  };
  const model = optionalString(record.model) ?? context.model;
  if (model !== undefined) created.model = model;
  for (const field of ["estimatedCost", "createdAt", "sourceTaskId"] as const) {
    const value = optionalString(record[field]);
    if (value !== undefined) created[field] = value;
  }
  if (context.requestId !== undefined) created.requestId = context.requestId;
  return created;
}

/** Keys under which models commonly report their result lists, in the order they are read. */
export const OUTPUT_LIST_KEYS = [
  "assets",
  "images",
  "videos",
  "audios",
  "outputs",
  "files",
  "resultUrls",
  "urls",
  "data",
] as const;

function outputFile(entry: unknown): OutputFile | undefined {
  if (typeof entry === "string") return entry === "" ? undefined : { url: entry };
  const record = asRecord(entry);
  if (!record) return undefined;
  const file: OutputFile = {};
  for (const field of ["key", "url", "expiresAt", "mime", "role"] as const) {
    const value = optionalString(record[field]);
    if (value !== undefined) file[field] = value;
  }
  if (file.url === undefined) {
    const alternative = optionalString(record.uri) ?? optionalString(record.href);
    if (alternative !== undefined) file.url = alternative;
  }
  for (const field of ["width", "height"] as const) {
    if (typeof record[field] === "number") file[field] = record[field];
  }
  if (record.pending === true) file.pending = true;
  if (record.unavailable === true) file.unavailable = true;
  return file.key === undefined && file.url === undefined ? undefined : file;
}

/**
 * Read the output files of a task without assuming one output shape. Looks at the first list found
 * under {@link OUTPUT_LIST_KEYS}; entries may be URL strings or objects with `key` / `url`.
 * URLs are short-lived: never persist them - use `key` with `createDownloadUrl` for a fresh one.
 * Returns an empty array when there is no output (not succeeded, expired or purged).
 */
export function collectOutputFiles(output: unknown): OutputFile[] {
  const record = asRecord(output);
  if (!record) return [];
  for (const key of OUTPUT_LIST_KEYS) {
    const list = record[key];
    if (!Array.isArray(list)) continue;
    const files = list.map(outputFile).filter((file): file is OutputFile => file !== undefined);
    if (files.length > 0) return files;
  }
  return [];
}
