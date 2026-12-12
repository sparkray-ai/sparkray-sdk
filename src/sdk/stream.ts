import {
  SparkRayError,
  SparkRayStreamError,
  SparkRayStreamInterruptedError,
  SparkRayTimeoutError,
  SparkRayTransportError,
} from "./errors.js";
import { MAX_API_RESPONSE_BYTES, readResponseText } from "./response-body.js";

/** One parsed `data:` line of the stream: a chat-completion chunk. */
export type StreamChunk = Record<string, unknown>;

/**
 * An open text stream. Iterate it once (`for await`) to receive chat-completion chunks; `text`
 * accumulates `choices[0].delta.content` as it arrives. Iteration ends after `data: [DONE]`.
 *
 * - An `error` object inside a `data:` line raises {@link SparkRayStreamError}.
 * - An end without `[DONE]` (EOF, connection reset, idle timeout) raises
 *   {@link SparkRayStreamInterruptedError} with `partialText` and `taskId`.
 * - Nothing is ever retried: a second attempt would be a second paid request.
 */
export interface TaskStream extends AsyncIterable<StreamChunk> {
  /** From the `X-SparkRay-Task-Id` response header. */
  readonly taskId: string | undefined;
  readonly requestId: string | undefined;
  readonly status: number;
  /** Text received so far. */
  readonly text: string;
  /** Whether `data: [DONE]` was received. */
  readonly done: boolean;
  /** Read the stream to the end and return the whole text. */
  collectText(): Promise<string>;
  /** Stop reading and release the connection. The request may still be billed. */
  cancel(): Promise<void>;
}

export interface OpenTaskStreamOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  transport: typeof fetch;
  /** Applies to the response headers and then to every gap between two reads. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Turn a non-stream reply (status + body text) into a typed API error. */
  toError: (response: Response, text: string) => Error;
  networkError: (cause: unknown) => Error;
}

/** A single SSE line longer than this is refused rather than buffered without bound. */
const MAX_STREAM_LINE_BYTES = MAX_API_RESPONSE_BYTES;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function deltaText(chunk: StreamChunk): string {
  const choices = chunk.choices;
  if (!Array.isArray(choices)) return "";
  const first = asRecord(choices[0]);
  const delta = asRecord(first?.delta);
  return typeof delta?.content === "string" ? delta.content : "";
}

function streamErrorMessage(detail: unknown): string {
  const record = asRecord(detail);
  const message = typeof record?.message === "string" ? record.message : typeof detail === "string" ? detail : "";
  return message ? `the stream reported an error: ${message}` : "the stream reported an error";
}

/**
 * Send the stream request and check the reply before anything is parsed: a non-2xx status or a
 * JSON body becomes a typed error; only `text/event-stream` is read as a stream.
 */
export async function openTaskStream(options: OpenTaskStreamOptions): Promise<TaskStream> {
  const controller = new AbortController();
  const parent = options.signal;
  const onParentAbort = (): void => controller.abort(parent?.reason);
  if (parent?.aborted) throw parent.reason instanceof Error ? parent.reason : new SparkRayTransportError("operation canceled");
  parent?.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new SparkRayTimeoutError(options.timeoutMs)), options.timeoutMs);
  };
  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const release = (): void => {
    disarm();
    parent?.removeEventListener("abort", onParentAbort);
  };
  const failure = (error: unknown): Error => {
    if (parent?.aborted) {
      return parent.reason instanceof Error ? parent.reason : new SparkRayTransportError("operation canceled");
    }
    if (controller.signal.reason instanceof SparkRayTimeoutError) return controller.signal.reason;
    if (error instanceof SparkRayError) return error;
    return options.networkError(error);
  };

  arm();
  let response: Response;
  try {
    response = await options.transport(options.url, {
      method: "POST",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    });
  } catch (error) {
    release();
    throw failure(error);
  }

  const taskId = response.headers.get("x-sparkray-task-id") ?? undefined;
  const requestId =
    response.headers.get("x-sparkray-request-id") ?? response.headers.get("x-request-id") ?? undefined;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

  if (!response.ok || !contentType.includes("text/event-stream")) {
    let text: string;
    try {
      text = await readResponseText(
        response,
        controller.signal,
        () => new SparkRayTransportError(`API response exceeded ${MAX_API_RESPONSE_BYTES} bytes`),
      );
    } catch (error) {
      release();
      throw failure(error);
    }
    release();
    if (!response.ok) throw options.toError(response, text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const record = asRecord(parsed);
    if (record && (record.error !== undefined || (typeof record.code === "number" && record.code !== 200))) {
      throw options.toError(response, text);
    }
    throw new SparkRayStreamError(
      `expected a text/event-stream response, got ${contentType || "no content type"}`,
      { taskId },
    );
  }

  if (!response.body) {
    release();
    throw new SparkRayStreamInterruptedError({ taskId });
  }

  /* The idle timer runs only while waiting for bytes, never while the caller handles a chunk. */
  disarm();
  const reader = response.body.getReader();
  /* A body need not honor the fetch signal, so every read also races the abort itself. */
  let rejectAborted: (reason: unknown) => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject;
  });
  aborted.catch(() => undefined);
  const onAbort = (): void => {
    rejectAborted(controller.signal.reason);
    void reader.cancel(controller.signal.reason).catch(() => undefined);
  };
  if (controller.signal.aborted) onAbort();
  else controller.signal.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  let done = false;
  let started = false;
  let closed = false;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    release();
    controller.signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => undefined);
  };

  async function* chunks(): AsyncGenerator<StreamChunk, void, undefined> {
    let buffer = "";
    let data: string[] = [];
    try {
      for (;;) {
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          arm();
          read = await Promise.race([reader.read(), aborted]);
          disarm();
        } catch (error) {
          disarm();
          const cause = failure(error);
          if (parent?.aborted) throw cause;
          throw new SparkRayStreamInterruptedError({ taskId, partialText: text, cause });
        }
        if (read.done) {
          buffer += decoder.decode();
          buffer += "\n\n";
        } else {
          buffer += decoder.decode(read.value, { stream: true });
        }
        let newline: number;
        while ((newline = buffer.search(/\r\n|\r|\n/)) !== -1) {
          /* A trailing "\r" may be the first half of a "\r\n" split across two reads. */
          if (!read.done && newline === buffer.length - 1 && buffer[newline] === "\r") break;
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + (buffer.startsWith("\r\n", newline) ? 2 : 1));
          if (line === "") {
            if (data.length === 0) continue;
            const payload = data.join("\n");
            data = [];
            if (payload.trim() === "[DONE]") {
              done = true;
              return;
            }
            let chunk: unknown;
            try {
              chunk = JSON.parse(payload);
            } catch {
              throw new SparkRayStreamError("the stream sent a chunk that is not JSON", {
                taskId,
                partialText: text,
              });
            }
            const record = asRecord(chunk);
            if (!record) {
              throw new SparkRayStreamError("the stream sent a chunk that is not a JSON object", {
                taskId,
                partialText: text,
              });
            }
            if (record.error !== undefined && record.error !== null) {
              throw new SparkRayStreamError(streamErrorMessage(record.error), {
                taskId,
                partialText: text,
                detail: record.error,
              });
            }
            text += deltaText(record);
            yield record;
          } else if (line.startsWith("data:")) {
            data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
          }
          /* Comments (`:`) and other SSE fields (`event:`, `id:`, `retry:`) are ignored. */
        }
        if (buffer.length > MAX_STREAM_LINE_BYTES) {
          throw new SparkRayStreamError("the stream sent a line that is too long", { taskId, partialText: text });
        }
        if (read.done) throw new SparkRayStreamInterruptedError({ taskId, partialText: text });
      }
    } finally {
      await close();
    }
  }

  const stream: TaskStream = {
    taskId,
    requestId,
    status: response.status,
    get text() {
      return text;
    },
    get done() {
      return done;
    },
    [Symbol.asyncIterator]() {
      if (started) throw new TypeError("a stream can be read only once");
      started = true;
      return chunks();
    },
    async collectText() {
      for await (const _chunk of stream) {
        /* `text` accumulates as the chunks arrive. */
      }
      return text;
    },
    cancel: close,
  };
  return stream;
}
