import {
  SparkRayApiError,
  SparkRayConflictError,
  SparkRayError,
  SparkRayTaskFailedError,
  SparkRayTransportError,
  SparkRayWaitTimeoutError,
} from "./errors.js";
import type { BatchRow, CreatedTask } from "./types.js";

/** What an abort is thrown as. A reason that is not an Error becomes the cause of one. */
export function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new SparkRayTransportError("operation canceled", { cause: signal.reason });
}

/**
 * What is known about one create across all of its attempts. Once a single attempt ends without a
 * clear answer, a later 429 or 4xx does not prove that nothing was created.
 */
export class SubmissionTrace {
  /** How many attempts reached the transport. */
  attempts = 0;
  /** At least one attempt may have been accepted. */
  unknown = false;
  /** The ID of an accepted task whose response body could not be used. */
  taskId: string | undefined;

  constructor(
    readonly idempotencyKey: string,
    readonly expectedCost?: string | undefined,
  ) {}

  /** A 4xx created nothing, except 408: like a 5xx, it can follow an accepted task. */
  answered(status: number): void {
    if (status < 400 || status >= 500 || status === 408) this.unknown = true;
  }

  /** Reads the ID from a 2xx only: some refusals carry the header too. */
  accepted(response: Response): void {
    const id = response.ok ? response.headers.get("x-sparkray-task-id") : null;
    if (id !== null && /^[\w-]{1,128}$/.test(id)) this.taskId = id;
  }
}

const firstAnswers = new WeakSet<CreatedTask>();

/** Remember a task that came back on the first request of its create. */
export function noteFirstAnswer(task: CreatedTask, trace: SubmissionTrace): void {
  if (trace.attempts === 1) firstAnswers.add(task);
}

/**
 * True when the create was answered by its first request. If that answer already names an ended task,
 * the task is from an earlier call. After a retry it may be one that this call created a moment ago.
 */
export function isFirstAnswer(task: CreatedTask): boolean {
  return firstAnswers.has(task);
}

interface SubmissionFields {
  taskId?: string | undefined;
  idempotencyKey?: string | undefined;
  outcomeUnknown?: boolean | undefined;
}

/** Errors built by `copyOf`. Each belongs to one call, so it is safe to add to. */
const copies = new WeakSet<Error>();

/**
 * The same error, built again with another message. An abort reason or a callback's error belongs to
 * the caller and may be shared by several calls, so it is never written to.
 */
function copyOf(original: Error, message: string): Error {
  const copy =
    original instanceof DOMException
      ? new DOMException(message, original.name)
      : (Object.setPrototypeOf(new Error(message), Object.getPrototypeOf(original) as object) as Error);
  for (const key of Object.keys(original)) {
    Object.defineProperty(copy, key, { ...Object.getOwnPropertyDescriptor(original, key)!, configurable: true });
  }
  Object.defineProperty(copy, "cause", { value: original, configurable: true, writable: true });
  copies.add(copy);
  return copy;
}

/** Add facts to an error without changing its class. */
function withDetails(error: Error, fields: SubmissionFields, note: string, signal: AbortSignal | undefined): Error {
  const { message } = error;
  const text = note === "" ? message : `${message}${/[.!?]$/.test(message) ? "" : "."} ${note}`;
  const named = (error as SubmissionFields).taskId;
  const ours =
    (error instanceof SparkRayError || copies.has(error)) &&
    error !== signal?.reason &&
    // A callback may have failed on a different task. Keep that error's own facts.
    (named === undefined || fields.taskId === undefined || named === fields.taskId);
  const target = ours ? error : copyOf(error, text);
  if (ours && text !== message) {
    // Defined rather than assigned: an abort error inherits `message` as a getter.
    Object.defineProperty(target, "message", { value: text, configurable: true, writable: true });
    if (typeof target.stack === "string") target.stack = target.stack.replace(message, () => text);
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) Object.defineProperty(target, key, { value, enumerable: true, configurable: true });
  }
  return target;
}

/** An error raised while creating a task, with the key that was sent and whether it may exist. */
export function createFailed(error: unknown, trace: SubmissionTrace, signal: AbortSignal | undefined): unknown {
  if (trace.attempts === 0 || !(error instanceof Error)) return error;
  const { idempotencyKey, expectedCost, taskId } = trace;
  if (taskId !== undefined) return afterAcceptance(error, { taskId, idempotencyKey }, signal);
  const request = expectedCost === undefined ? "unchanged" : `unchanged, including expectedCost ${expectedCost},`;
  return withDetails(
    error,
    { idempotencyKey, outcomeUnknown: trace.unknown },
    trace.unknown
      ? `The task may already have been created. Send the same request again ${request} with idempotency key ${idempotencyKey} to get that task back without paying twice.`
      : "",
    signal,
  );
}

/**
 * An error raised by a paid prompt rewrite. Its key behaves differently from a task's: it returns a
 * finished rewrite again, but answers 409 while the first one runs and after it failed.
 */
export function rewriteFailed(error: unknown, trace: SubmissionTrace, signal: AbortSignal | undefined): unknown {
  if (trace.attempts === 0 || !(error instanceof Error)) return error;
  const { idempotencyKey } = trace;
  const reason = error instanceof SparkRayApiError ? error.reason : undefined;
  // The first request with this key may still be running, and is charged if it finishes.
  const taken = error instanceof SparkRayConflictError;
  // These two are 503s, but they say for certain that nothing was charged.
  const unknown = taken || (trace.unknown && reason !== "ENHANCEMENT_FAILED" && reason !== "ENHANCEMENT_UNAVAILABLE");
  let note = "";
  if (taken) {
    note = `A rewrite with idempotency key ${idempotencyKey} is still running, or it failed without a charge. If it failed, use a new key to try again.`;
  } else if (unknown) {
    note = `The rewrite may already be done and charged. Send the same request again with idempotency key ${idempotencyKey}: a finished rewrite is returned without a second charge, and a 409 means it is still running or it failed without a charge.`;
  } else if (reason === "ENHANCEMENT_FAILED" || reason === "CONTENT_REJECTED") {
    note = "Use a new idempotency key to try again.";
  }
  return withDetails(error, { idempotencyKey, outcomeUnknown: unknown }, note, signal);
}

/** An error raised after a task was accepted, with what is needed to pick that task up again. */
export function afterAcceptance(
  thrown: unknown,
  task: { taskId: string; idempotencyKey: string },
  signal: AbortSignal | undefined,
): Error {
  // Only an abort reason or a callback can be something other than an Error, which cannot carry an ID.
  const error =
    thrown instanceof Error
      ? thrown
      : signal?.aborted && thrown === signal.reason
        ? abortError(signal)
        : new SparkRayTransportError("callback failed", { cause: thrown });
  // These two already name the task and say what to do with it.
  const explained = error instanceof SparkRayWaitTimeoutError || error instanceof SparkRayTaskFailedError;
  return withDetails(
    error,
    { taskId: task.taskId, idempotencyKey: task.idempotencyKey },
    explained
      ? ""
      : `Task ${task.taskId} was created and is billed normally. Use this ID to get its result; do not submit it again.`,
    signal,
  );
}

/** Name the task on a failed read. The caller already has the ID, so the wording stays as it is. */
export function whileWaiting(error: unknown, taskId: string): unknown {
  return error instanceof SparkRayError ? withDetails(error, { taskId }, "", undefined) : error;
}

/** The error a batch ends with: one row's own error, plus where every row stands. */
export function batchFailed(error: unknown, rows: readonly BatchRow[], signal: AbortSignal | undefined): unknown {
  if (!(error instanceof Error)) return error;
  const count = (status: BatchRow["status"], label: string): string[] => {
    const total = rows.filter((row) => row.status === status).length;
    return total === 0 ? [] : [`${total} ${label}`];
  };
  const counts = [
    `${rows.filter((row) => row.status === "succeeded").length} of ${rows.length} rows succeeded`,
    ...count("failed", "failed"),
    ...count("accepted", "accepted but not finished"),
    ...count("unknown", "with an unknown outcome"),
    ...count("refused", "refused"),
    ...count("not_started", "not started"),
  ];
  const target = withDetails(error, {}, `Batch: ${counts.join(", ")}. See batchRows on this error.`, signal);
  // Not enumerable: the rows refer back to this error, and their outputs hold signed URLs that do
  // not belong in logs.
  Object.defineProperty(target, "batchRows", { value: rows, configurable: true });
  return target;
}
