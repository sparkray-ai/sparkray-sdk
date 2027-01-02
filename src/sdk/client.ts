import { runBatch, downloadOutputs, type RunBatchOptions } from "./batch.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { SDK_VERSION } from "../generated/package-version.js";
import { SparkRayAssets } from "./assets.js";
import { decodeBase64Media } from "./base64.js";
import { unusedProxyHint } from "./env-proxy.js";
import { requireIdentifier } from "./identifiers.js";
import { MAX_API_RESPONSE_BYTES, describeForeignBody, readResponseText } from "./response-body.js";
import { evaluateQuote, normalizeMaxCost } from "./spend-guard.js";
import { openTaskStream, type TaskStream } from "./stream.js";
import {
  SubmissionTrace,
  abortError,
  afterAcceptance,
  createFailed,
  noteFirstAnswer,
  rewriteFailed,
  whileWaiting,
} from "./submission.js";
import { isTerminal, normalizeCreatedTask, normalizeTaskList, normalizeTaskRecord } from "./tasks.js";
import { parseUsdNanos } from "./money.js";
export { MAX_API_RESPONSE_BYTES } from "./response-body.js";

import {
  SparkRayApiError,
  SparkRayConcurrencyLimitError,
  SparkRaySpendDeclinedError,
  SparkRayTaskFailedError,
  SparkRayTimeoutError,
  SparkRayTransportError,
  SparkRayUploadError,
  SparkRayWaitTimeoutError,
  createApiError,
  isConcurrencyLimit,
} from "./errors.js";
import type {
  ApiModel,
  AssetEntity,
  AssetEntityList,
  AssetsUsage,
  EnhancePromptInput,
  EnhancedPrompt,
  ListAssetEntitiesOptions,
  Balance,
  BillableRequestOptions,
  CreateGuardedTaskOptions,
  CreateTaskInput,
  CreateTaskOptions,
  CreatedTask,
  DownloadTicket,
  GuardedTask,
  ImportFileInput,
  ListModelsOptions,
  ListTasksOptions,
  ModelIdList,
  ModelList,
  ProbeResult,
  PromptEnhanceOffer,
  PurgeTaskResult,
  QuoteTaskInput,
  RequestOptions,
  RetryTaskOptions,
  RunTaskOptions,
  ServiceStatus,
  SparkRayClientOptions,
  StreamTaskInput,
  StreamTaskOptions,
  TaskList,
  TaskQuote,
  TaskRecord,
  UploadBytesOptions,
  UploadContentType,
  UploadedFile,
  UploadFileOptions,
  UploadTicket,
  UsageOptions,
  UsageReport,
  WaitForTaskOptions,
} from "./types.js";

export const DEFAULT_API_BASE_URL = "https://api.sparkray.ai";
export const DEFAULT_SERVICE_BASE_URL = "https://api.sparkray.ai";
export const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * The timeout for the hop that uploads straight to object storage, kept separate from "one API
 * call": moving tens of megabytes in 30 seconds demands a fast, steady upstream, and cutting the
 * connection halfway reads like a network fault when the client did the cutting.
 */
export const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** A prompt rewrite tries up to four models for 10 seconds each, then has 10 seconds to settle. */
const ENHANCE_TIMEOUT_MS = 50_000;
/** A task's `deadlineAt` is `createdAt` + 20 minutes; waits default to that plus this grace. */
export const DEFAULT_WAIT_GRACE_MS = 60_000;
/** Used for the wait until a task record (and its `deadlineAt`) has been read. */
export const DEFAULT_WAIT_TIMEOUT_MS = 20 * 60_000 + DEFAULT_WAIT_GRACE_MS;
export const DEFAULT_WAIT_INTERVAL_MS = 2_000;
export const MAX_DEFAULT_WAIT_INTERVAL_MS = 20_000;
export const MIN_POLL_AFTER_HINT_MS = 500;
export const MAX_POLL_AFTER_HINT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_RETRY_DELAY_MS = 8_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

type Surface = "job" | "unified";
type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

interface RequestConfiguration {
  surface: Surface;
  body?: unknown;
  headers?: Record<string, string> | undefined;
  retryable?: boolean;
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** The key capability this route needs; used to word a 403. */
  capability?: string | undefined;
  /** Set for the quote endpoint, where 503 means pricing is unavailable. */
  quote?: boolean | undefined;
  /** Set for a create: records what each attempt proves about the task. */
  trace?: SubmissionTrace | undefined;
}

interface ApiResult<T> {
  data: T;
  requestId: string | undefined;
  status: number;
  headers: Headers;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const CONTENT_TYPES_BY_EXTENSION = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".key": "application/vnd.apple.keynote",
  ".pages": "application/vnd.apple.pages",
  ".numbers": "application/vnd.apple.numbers",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".safetensors": "application/octet-stream",
} as const satisfies Record<string, UploadContentType>;

function isLoopbackOrInternal(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized.startsWith("127.") ||
    normalized.endsWith(".internal")
  );
}

/**
 * Validate a base URL and reduce it to the origin (plus any proxy path prefix). A trailing
 * `/api/v1` or `/v1` is dropped, because the client addresses both surfaces from one origin.
 */
function normalizeOrigin(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${label} must be an absolute URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackOrInternal(url.hostname))) {
    throw new TypeError(
      `${label} must use HTTPS; HTTP is allowed only for loopback development or .internal private networks`,
    );
  }
  if (url.username || url.password) throw new TypeError(`${label} must not contain credentials`);
  if (url.search || url.hash) throw new TypeError(`${label} must not contain a query or fragment`);
  return url
    .toString()
    .replace(/\/+$/, "")
    .replace(/\/(?:api\/)?v1$/, "");
}

/** A failure envelope may carry `data: {"reason": "<code>"}`; any non-empty string is kept. */
function failureReason(data: unknown): string | undefined {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" && reason.length > 0 ? reason : undefined;
}

function parseIntegerHeader(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

const MAX_PARSED_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1_000;

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return MAX_PARSED_RETRY_AFTER_MS;
    if (seconds <= 0) return 0;
    return Math.min(MAX_PARSED_RETRY_AFTER_MS, Math.round(seconds * 1_000));
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.min(MAX_PARSED_RETRY_AFTER_MS, Math.max(0, date - now));
}

function parsePollAfterMs(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  if (parsed <= MIN_POLL_AFTER_HINT_MS) return MIN_POLL_AFTER_HINT_MS;
  if (parsed >= MAX_POLL_AFTER_HINT_MS) return MAX_POLL_AFTER_HINT_MS;
  return Math.round(parsed);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Whether a 429 body says "too many active tasks" - which never clears by waiting a moment. */
function bodySaysConcurrencyLimit(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const record = asRecord(parsed);
  if (!record) return false;
  const error = asRecord(record.error);
  const message =
    typeof record.msg === "string"
      ? record.msg
      : typeof error?.message === "string"
        ? error.message
        : "";
  return isConcurrencyLimit(record.code ?? error?.code, message);
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function validateWaitOptions(options: WaitForTaskOptions): void {
  const { intervalMs, maxIntervalMs, timeoutMs } = options;
  if (
    intervalMs !== undefined &&
    (!Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60_000)
  ) {
    throw new TypeError("intervalMs must be an integer between 100 and 60000");
  }
  if (
    maxIntervalMs !== undefined &&
    (!Number.isInteger(maxIntervalMs) || maxIntervalMs < 100 || maxIntervalMs > 60_000)
  ) {
    throw new TypeError("maxIntervalMs must be an integer between 100 and 60000");
  }
  if (intervalMs !== undefined && maxIntervalMs !== undefined && maxIntervalMs < intervalMs) {
    throw new TypeError("maxIntervalMs must be at least intervalMs");
  }
  if (
    timeoutMs !== undefined &&
    (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 24 * 60 * 60_000)
  ) {
    throw new TypeError("timeoutMs must be an integer between 1 and 86400000");
  }
}

function deadlineSignal(timeoutMs: number, parent: AbortSignal | undefined, reason: () => Error) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onAbort, { once: true });
  if (parent?.aborted) onAbort();
  const timer = setTimeout(() => controller.abort(reason()), Math.max(0, timeoutMs));
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

// A user callback may run asynchronously, but must not prevent the local wait from expiring or
// being cancelled; no attempt is made to cancel the callback's own work.
function waitForCallback(callback: () => void | Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw abortError(signal);
        return callback();
      })
      .then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(
            error instanceof Error
              ? error
              : new SparkRayTransportError("callback failed", { cause: error }),
          );
        },
      );
  });
}

/** Errors worth another poll inside the same wait: network, 429 rate limit, 5xx. */
function isTransientPollError(error: unknown): boolean {
  if (error instanceof SparkRayWaitTimeoutError) return false;
  if (error instanceof SparkRayTransportError) return true;
  if (error instanceof SparkRayConcurrencyLimitError) return false;
  return error instanceof SparkRayApiError && (error.status === 429 || error.status >= 500);
}

const SUPPORTED_UPLOAD_EXTENSIONS = Object.keys(CONTENT_TYPES_BY_EXTENSION)
  .map((extension) => extension.slice(1))
  .join(", ");

function inferContentType(filePath: string): UploadContentType {
  const contentType = (CONTENT_TYPES_BY_EXTENSION as Record<string, UploadContentType | undefined>)[
    extname(filePath).toLowerCase()
  ];
  if (!contentType) {
    throw new TypeError(
      `contentType is required unless the file extension is one of: ${SUPPORTED_UPLOAD_EXTENSIONS}`,
    );
  }
  return contentType;
}

/** Model IDs contain `/` and are sent as path segments, each one encoded on its own. */
function modelPath(model: string): string {
  return requireIdentifier(model, "model")
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function requirePositiveDecimal(value: string, label: string): string {
  const nanos = parseUsdNanos(value);
  if (typeof value !== "string" || nanos === undefined || nanos <= 0n) {
    throw new TypeError(`${label} must be a positive decimal USD string`);
  }
  return value;
}

function taskBody(payload: CreateTaskInput): Record<string, unknown> {
  const webhookUrl = payload.webhookUrl ?? payload.callBackUrl;
  return {
    model: requireIdentifier(payload.model, "model"),
    input: payload.input ?? {},
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    ...(payload.expectedCost === undefined
      ? {}
      : { expectedCost: requirePositiveDecimal(payload.expectedCost, "expectedCost") }),
  };
}

export class SparkRayClient {
  private readonly apiKey: string | undefined;
  private readonly origin: string;
  private readonly serviceOrigin: string;
  private readonly timeoutMs: number;
  private readonly enhanceTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly transport: typeof fetch;
  /** Whether requests go through the runtime's own fetch, the one that may ignore a proxy. */
  private readonly platformFetch: boolean;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  private readonly generateIdempotencyKey: () => string;
  private readonly onResponse: SparkRayClientOptions["onResponse"];

  /**
   * The asset library the key reaches: save files once and reference them as `sparkray://a/<id>`
   * in model inputs until they are deleted.
   */
  readonly assets: SparkRayAssets;

  constructor(options: SparkRayClientOptions = {}) {
    this.onResponse = options.onResponse;
    const configuredKey = options.apiKey ?? process.env.SPARKRAY_API_KEY;
    this.apiKey = configuredKey?.trim() || undefined;
    this.origin = normalizeOrigin(
      options.apiBaseUrl ?? process.env.SPARKRAY_API_BASE_URL ?? DEFAULT_API_BASE_URL,
      "apiBaseUrl",
    );
    this.serviceOrigin = normalizeOrigin(
      options.serviceBaseUrl ?? process.env.SPARKRAY_SERVICE_BASE_URL ?? this.origin,
      "serviceBaseUrl",
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.enhanceTimeoutMs = options.timeoutMs ?? ENHANCE_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
    this.transport = options.fetch ?? globalThis.fetch;
    this.platformFetch = this.transport === globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.sleep = options.sleep ?? defaultSleep;
    this.generateIdempotencyKey = options.generateIdempotencyKey ?? randomUUID;

    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) {
      throw new TypeError("timeoutMs must be an integer between 1 and 120000");
    }
    if (
      !Number.isInteger(this.uploadTimeoutMs) ||
      this.uploadTimeoutMs < 1 ||
      this.uploadTimeoutMs > 60 * 60_000
    ) {
      throw new TypeError("uploadTimeoutMs must be an integer between 1 and 3600000");
    }
    if (!Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 5) {
      throw new TypeError("maxRetries must be an integer between 0 and 5");
    }
    if (!Number.isInteger(this.retryBaseDelayMs) || this.retryBaseDelayMs < 1) {
      throw new TypeError("retryBaseDelayMs must be a positive integer");
    }
    if (!Number.isInteger(this.maxRetryDelayMs) || this.maxRetryDelayMs < this.retryBaseDelayMs) {
      throw new TypeError("maxRetryDelayMs must be an integer no smaller than retryBaseDelayMs");
    }
    if (!Number.isInteger(this.maxRetryAfterMs) || this.maxRetryAfterMs < 0) {
      throw new TypeError("maxRetryAfterMs must be a non-negative integer");
    }
    if (typeof this.transport !== "function")
      throw new TypeError("a fetch implementation is required");
    this.assets = new SparkRayAssets({
      request: (method, path, configuration) =>
        this.apiRequest(method, path, {
          ...configuration,
          surface: "job",
          capability: method === "GET" ? "read_assets" : "manage_assets",
        }),
      uploadFile: (filePath, options) => this.uploadFile(filePath, options),
      generateIdempotencyKey: () => this.generateIdempotencyKey(),
    });
  }

  getAssetsUsage(options: RequestOptions = {}): Promise<AssetsUsage> {
    return this.apiRequest("GET", "/assets/usage", {
      surface: "job", capability: "read_assets", retryable: true, signal: options.signal,
    });
  }

  listAssetEntities(options: ListAssetEntitiesOptions = {}): Promise<AssetEntityList> {
    const query = new URLSearchParams();
    if (options.kind !== undefined) query.set("kind", options.kind);
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return this.apiRequest("GET", `/assets/entities${query.size ? `?${query}` : ""}`, {
      surface: "job", capability: "read_assets", retryable: true, signal: options.signal,
    });
  }

  async getAssetEntity(entityId: string, options: RequestOptions = {}): Promise<AssetEntity> {
    const id = requireIdentifier(entityId, "entityId");
    if (id === "." || id === "..") throw new TypeError("invalid entityId");
    return this.apiRequest("GET", `/assets/entities/${encodeURIComponent(id)}`, {
      surface: "job", capability: "read_assets", retryable: true, signal: options.signal,
    });
  }

  /** Anonymous offer. No API key or prompt is sent to the catalog. */
  async getPromptEnhanceOffer(options: RequestOptions = {}): Promise<PromptEnhanceOffer> {
    const path = "/console/v1/catalog/prompt-enhance";
    const { response, text } = await this.fetchWithRetry(
      `${this.origin}${path}`, { method: "GET", headers: { Accept: "application/json" } }, true, options.signal,
    );
    return this.parseResponse<PromptEnhanceOffer>(response, text, { surface: "job", method: "GET", path }).data;
  }

  /**
   * Paid rewrite, never retried automatically. A failure carries the `idempotencyKey` it was sent
   * with, including a generated one, and `outcomeUnknown`. Reuse the key only for the same request:
   * it returns the finished rewrite without charging again, and a 409 while the first one runs or
   * after it failed. Waits up to 50 seconds unless the client has its own `timeoutMs`.
   */
  async enhancePrompt(input: EnhancePromptInput, options: BillableRequestOptions = {}): Promise<EnhancedPrompt> {
    const { taskType, ...body } = input;
    if (!input.prompt.trim()) throw new TypeError("prompt is required");
    const idempotencyKey = this.idempotencyKey(options.idempotencyKey);
    const trace = new SubmissionTrace(idempotencyKey);
    try {
      return await this.apiRequest("POST", "/prompts/enhance", {
        surface: "job", capability: "run_models", signal: options.signal,
        headers: { "Idempotency-Key": idempotencyKey },
        body: { ...body, task: taskType },
        timeoutMs: this.enhanceTimeoutMs,
        trace,
      });
    } catch (error) {
      throw rewriteFailed(error, trace, options.signal);
    }
  }

  /* -------------------------------------------------------------------------- service status */

  /**
   * Liveness without a key: `/healthz` decides, and a 404 from `/readyz` means "this deployment
   * does not have that probe" rather than "not ready". Genuine unreadiness answers 503.
   */
  async getStatus(options: RequestOptions = {}): Promise<ServiceStatus> {
    const [health, readiness] = await Promise.all([
      this.probe("/healthz", options.signal),
      this.probe("/readyz", options.signal),
    ]);
    return {
      operational: health.ok && (readiness.ok || readiness.status === 404),
      health,
      readiness,
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  /* ---------------------------------------------------------------------------------- models */

  /**
   * `GET /v1/models`: model IDs only, no prices. Needs no key capability, costs nothing and
   * changes nothing - the recommended connectivity check for a new key.
   */
  listModelIds(options: RequestOptions = {}): Promise<ModelIdList> {
    return this.apiRequest<ModelIdList>("GET", "/models", {
      surface: "unified",
      retryable: true,
      signal: options.signal,
    });
  }

  /** `GET /api/v1/models`: the catalog with prices. */
  listModels(options: ListModelsOptions = {}): Promise<ModelList> {
    const query = new URLSearchParams();
    if (options.modality !== undefined) query.set("modality", options.modality);
    if (options.provider !== undefined) query.set("provider", options.provider);
    if (options.task !== undefined) query.set("task", options.task);
    if (options.search !== undefined) query.set("search", options.search);
    if (options.includeSchema !== undefined)
      query.set("includeSchema", options.includeSchema ? "1" : "0");
    if (options.includeExamples !== undefined)
      query.set("includeExamples", options.includeExamples ? "1" : "0");
    const suffix = query.size === 0 ? "" : `?${query.toString()}`;
    return this.apiRequest<ModelList>("GET", `/models${suffix}`, {
      surface: "job",
      retryable: true,
      signal: options.signal,
    });
  }

  /** `GET /api/v1/models/{model}`: one model's schema and pricing detail. */
  getModel(model: string, options: RequestOptions = {}): Promise<ApiModel> {
    return this.apiRequest<ApiModel>("GET", `/models/${modelPath(model)}`, {
      surface: "job",
      retryable: true,
      signal: options.signal,
    });
  }

  /* --------------------------------------------------------------------------------- account */

  /** Balance in USD (`balance` equals `available`). Needs `read_balance`. */
  getBalance(options: RequestOptions = {}): Promise<Balance> {
    return this.apiRequest<Balance>("GET", "/chat/credit", {
      surface: "job",
      retryable: true,
      signal: options.signal,
      capability: "read_balance",
    });
  }

  /** Spend and calls per day, model, origin and key. Defaults to the last 30 days. Needs `read_usage`. */
  getUsage(options: UsageOptions = {}): Promise<UsageReport> {
    const query = new URLSearchParams();
    for (const field of ["from", "to", "model", "state", "origin"] as const) {
      const value = options[field];
      if (value !== undefined) query.set(field, value);
    }
    return this.apiRequest<UsageReport>("GET", `/usage${query.size ? `?${query}` : ""}`, {
      surface: "job",
      retryable: true,
      signal: options.signal,
      capability: "read_usage",
    });
  }

  /* ----------------------------------------------------------------------------------- tasks */

  /** One page of the tasks this key created, newest first (`GET /v1/tasks`). Needs `read_tasks`. */
  async listTasks(options: ListTasksOptions = {}): Promise<TaskList> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) {
        throw new TypeError("limit must be an integer between 1 and 100");
      }
      query.set("limit", String(options.limit));
    }
    if (options.cursor !== undefined && options.cursor !== "") query.set("cursor", options.cursor);
    if (options.state !== undefined) {
      const states: readonly string[] =
        typeof options.state === "string" ? [options.state] : options.state;
      if (states.length > 0) query.set("state", states.join(","));
    }
    if (options.model !== undefined) {
      const models: readonly string[] =
        typeof options.model === "string" ? [options.model] : options.model;
      for (const model of models) query.append("model", model);
    }
    for (const field of ["from", "to", "id", "q"] as const) {
      const value = options[field];
      if (value !== undefined) query.set(field, value);
    }
    const raw = await this.apiRequest<unknown>("GET", `/tasks${query.size ? `?${query}` : ""}`, {
      surface: "unified",
      retryable: true,
      signal: options.signal,
      capability: "read_tasks",
    });
    return normalizeTaskList(raw);
  }

  /**
   * Every matching task, page by page, following `nextCursor`. `limit` sets the page size, not the
   * total; stop iterating to stop fetching. A cursor that repeats is refused rather than looped on.
   */
  async *listAllTasks(options: ListTasksOptions = {}): AsyncGenerator<TaskRecord, void, undefined> {
    const seen = new Set<string>();
    let cursor = options.cursor;
    for (;;) {
      const page = await this.listTasks({ ...options, cursor });
      yield* page.items;
      const next = page.nextCursor;
      if (!page.hasMore || !next) return;
      if (seen.has(next)) throw new TypeError("task listing returned a cursor it had already returned");
      seen.add(next);
      cursor = next;
    }
  }

  /** One task (`GET /v1/tasks/{id}`). Another key's task answers 404. Needs `read_tasks`. */
  async getTask(taskId: string, options: RequestOptions = {}): Promise<TaskRecord> {
    const id = encodeURIComponent(requireIdentifier(taskId, "taskId"));
    const raw = await this.apiRequest<unknown>("GET", `/tasks/${id}`, {
      surface: "unified",
      retryable: true,
      signal: options.signal,
      capability: "read_tasks",
    });
    return normalizeTaskRecord(raw);
  }

  /**
   * A free, read-only price estimate. It reserves nothing, creates nothing and is not a locked
   * price. Pass the result to {@link evaluateQuote}, or use {@link run} / {@link createGuardedTask},
   * which do that for you. A 503 raises `SparkRayPricingUnavailableError`.
   */
  quoteTask(payload: QuoteTaskInput, options: RequestOptions = {}): Promise<TaskQuote> {
    return this.apiRequest<TaskQuote>("POST", "/jobs/quote", {
      surface: "job",
      body: { model: requireIdentifier(payload.model, "model"), input: payload.input ?? {} },
      retryable: true,
      signal: options.signal,
      capability: "run_models",
      quote: true,
    });
  }

  runBatch(rows: readonly QuoteTaskInput[], options: RunBatchOptions): Promise<TaskRecord[]> {
    validateWaitOptions(options);
    return runBatch(this, rows, options);
  }

  downloadOutputs(task: TaskRecord, directory: string, transport = this.transport): Promise<string[]> {
    return downloadOutputs(this, task, directory, transport);
  }

  /**
   * Create a task (`POST /v1/tasks`). **Paid.** No quote is taken here: prefer {@link run} or
   * {@link createGuardedTask}, which quote first and fail closed.
   *
   * An `Idempotency-Key` is always sent - generated when not given - and reused for every
   * automatic retry, so a lost response never creates a second task. The key is returned on the
   * result, and on the error when the create fails; `outcomeUnknown` on that error says whether the
   * task may exist.
   */
  async createTask(payload: CreateTaskInput, options: CreateTaskOptions = {}): Promise<CreatedTask> {
    const body = taskBody(payload);
    const idempotencyKey = this.idempotencyKey(options.idempotencyKey);
    const trace = new SubmissionTrace(idempotencyKey, payload.expectedCost);
    try {
      const result = await this.apiCall<unknown>("POST", "/tasks", {
        surface: "unified",
        body,
        headers: { "Idempotency-Key": idempotencyKey },
        retryable: true,
        signal: options.signal,
        capability: "run_models",
        trace,
      });
      const task = normalizeCreatedTask(result.data, {
        idempotencyKey,
        requestId: result.requestId,
        model: body.model as string,
      });
      noteFirstAnswer(task, trace);
      return task;
    } catch (error) {
      throw createFailed(error, trace, options.signal);
    }
  }

  /**
   * Quote, check, then create - the spend guard:
   *
   * 1. Quote (free). A failed quote, including a 503, blocks the spend.
   * 2. Fail closed when the quote has no usable `amountUsd` (`SparkRayQuoteUnusableError`).
   * 3. Refuse when the worst case is above `maxCostUsd` (`SparkRayBudgetExceededError`).
   * 4. Ask `confirm`, when given; only a literal `true` continues (`SparkRaySpendDeclinedError`).
   * 5. Create with `expectedCost` set to the quoted amount exactly. If the server would reserve
   *    more, it refuses with `SparkRayPriceChangedError` and nothing is resubmitted.
   */
  async createGuardedTask(
    payload: Omit<CreateTaskInput, "expectedCost">,
    options: CreateGuardedTaskOptions = {},
  ): Promise<GuardedTask> {
    const maxCostUsd = normalizeMaxCost(options.maxCostUsd);
    const quote = await this.quoteTask(
      { model: payload.model, input: payload.input },
      { signal: options.signal },
    );
    const check = evaluateQuote(quote, maxCostUsd === undefined ? {} : { maxCostUsd });
    if (options.confirm) {
      let approved: unknown;
      try {
        approved = await options.confirm({ quote, check });
      } catch (error) {
        throw Object.assign(new SparkRaySpendDeclinedError(quote), { cause: error });
      }
      if (approved !== true) throw new SparkRaySpendDeclinedError(quote);
    }
    const task = await this.createTask(
      { ...payload, expectedCost: check.amountUsd },
      {
        ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
        signal: options.signal,
      },
    );
    return { task, quote, check };
  }

  /**
   * Retry a failed task as a NEW paid task from its retained request (`POST /api/v1/jobs/retry`).
   * An `Idempotency-Key` is always sent and reused across automatic retries.
   */
  async retryTask(taskId: string, options: RetryTaskOptions = {}): Promise<CreatedTask> {
    const idempotencyKey = this.idempotencyKey(options.idempotencyKey, 200);
    const trace = new SubmissionTrace(idempotencyKey, options.expectedCost);
    try {
      const result = await this.apiCall<unknown>("POST", "/jobs/retry", {
        surface: "job",
        body: {
          taskId: requireIdentifier(taskId, "taskId"),
          ...(options.expectedCost === undefined
            ? {}
            : { expectedCost: requirePositiveDecimal(options.expectedCost, "expectedCost") }),
        },
        headers: { "Idempotency-Key": idempotencyKey },
        retryable: true,
        signal: options.signal,
        capability: "run_models",
        trace,
      });
      return normalizeCreatedTask(result.data, { idempotencyKey, requestId: result.requestId });
    } catch (error) {
      throw createFailed(error, trace, options.signal);
    }
  }

  /**
   * Permanently remove a settled task's inputs and outputs (`DELETE /v1/tasks/{id}/content`).
   * Billing records stay. Idempotent. This is not cancel - there is no cancel. A task that is
   * queued, running, being verified or not yet settled answers 409. Needs `purge_tasks`.
   */
  purgeTask(taskId: string, options: RequestOptions = {}): Promise<PurgeTaskResult> {
    const id = encodeURIComponent(requireIdentifier(taskId, "taskId"));
    return this.apiRequest<PurgeTaskResult>("DELETE", `/tasks/${id}/content`, {
      surface: "unified",
      retryable: true,
      signal: options.signal,
      capability: "purge_tasks",
    });
  }

  /**
   * Poll `GET /v1/tasks/{id}` until the task is terminal. Starts at 2 s (`2s -> 3s -> 4.5s` in the
   * first ~15 s) and backs off progressively to 20 s with jitter, honoring `X-SparkRay-Poll-After-Ms`
   * and `Retry-After` on 429/503. Each poll is a single attempt (no nested retry amplification).
   * The default timeout is the task's `deadlineAt` plus 60 s. Network, 429 and 5xx poll errors are
   * retried inside the same timeout. On timeout, `SparkRayWaitTimeoutError` carries the task ID:
   * the task keeps running and is billed normally - resume polling, never resubmit.
   *
   * A task with `errorCode: "review_pending"` is being verified; it is not a failure and is
   * polled like any other running task.
   */
  async waitForTask(taskId: string, options: WaitForTaskOptions = {}): Promise<TaskRecord> {
    const id = requireIdentifier(taskId, "taskId");
    validateWaitOptions(options);
    const startedAt = this.now();
    let limit = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    let derived = options.timeoutMs !== undefined;
    let lastTask: TaskRecord | undefined;
    let attempt = 0;
    let consecutiveErrors = 0;
    const callerSpecifiedInterval =
      options.intervalMs !== undefined || options.maxIntervalMs !== undefined;
    const fixedInterval = options.intervalMs !== undefined && options.maxIntervalMs === undefined;
    const initialMs =
      options.intervalMs ??
      (options.maxIntervalMs !== undefined
        ? Math.min(DEFAULT_WAIT_INTERVAL_MS, options.maxIntervalMs)
        : DEFAULT_WAIT_INTERVAL_MS);
    const maxMs = options.maxIntervalMs ?? options.intervalMs ?? MAX_DEFAULT_WAIT_INTERVAL_MS;

    for (;;) {
      const remaining = limit - (this.now() - startedAt);
      if (remaining <= 0) throw new SparkRayWaitTimeoutError(id, limit, lastTask);
      const deadline = deadlineSignal(
        remaining,
        options.signal,
        () => new SparkRayWaitTimeoutError(id, limit, lastTask),
      );
      try {
        let fresh: TaskRecord | undefined;
        let pollAfterMs: number | undefined;
        let retryAfterMs: number | undefined;
        let hadTransientError = false;
        try {
          const polled = await this.pollTask(id, deadline.signal);
          fresh = polled.task;
          pollAfterMs = polled.pollAfterMs;
        } catch (error) {
          if (deadline.signal.aborted) throw abortError(deadline.signal);
          if (!isTransientPollError(error)) throw whileWaiting(error, id);
          hadTransientError = true;
          consecutiveErrors += 1;
          if (
            error instanceof SparkRayApiError &&
            error.retryAfterSeconds !== undefined &&
            error.retryAfterSeconds > 0
          ) {
            retryAfterMs = this.positiveJitter(error.retryAfterSeconds * 1_000, 0.25);
          }
        }
        if (fresh) {
          consecutiveErrors = 0;
          lastTask = fresh;
          if (!derived) {
            derived = true;
            const deadlineAt = fresh.deadlineAt ? Date.parse(fresh.deadlineAt) : Number.NaN;
            if (!Number.isNaN(deadlineAt)) limit = deadlineAt + DEFAULT_WAIT_GRACE_MS - startedAt;
          }
          if (options.onUpdate) {
            const task = fresh;
            await waitForCallback(() => options.onUpdate!(task), deadline.signal);
          }
          if (deadline.signal.aborted) throw abortError(deadline.signal);
          if (isTerminal(fresh)) {
            if (options.throwOnFailure && fresh.state !== "succeeded") {
              throw new SparkRayTaskFailedError(fresh);
            }
            return fresh;
          }
        }
        const left = limit - (this.now() - startedAt);
        if (left <= 0) throw new SparkRayWaitTimeoutError(id, limit, lastTask);
        const pollDelay =
          !hadTransientError && !callerSpecifiedInterval && pollAfterMs !== undefined
            ? this.positiveJitter(pollAfterMs, 0.15)
            : fixedInterval
              ? initialMs
              : this.pollJitter(Math.min(maxMs, Math.round(initialMs * 1.5 ** attempt)));
        let delay = pollDelay;
        if (hadTransientError) {
          const errorDelay = fixedInterval
            ? initialMs
            : this.pollJitter(Math.min(maxMs, Math.round(initialMs * 2 ** Math.min(consecutiveErrors, 10))));
          delay = Math.max(pollDelay, errorDelay, retryAfterMs ?? 0);
        }
        attempt += 1;
        await this.sleep(Math.min(delay, left), deadline.signal);
      } finally {
        deadline.dispose();
      }
    }
  }

  /** Single-attempt task read used inside waitForTask (no inner retry amplification). */
  private async pollTask(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<{ task: TaskRecord; pollAfterMs: number | undefined }> {
    const id = encodeURIComponent(requireIdentifier(taskId, "taskId"));
    const result = await this.apiCall<unknown>("GET", `/tasks/${id}`, {
      surface: "unified",
      retryable: false,
      signal,
      capability: "read_tasks",
    });
    return {
      task: normalizeTaskRecord(result.data),
      pollAfterMs: parsePollAfterMs(result.headers.get("x-sparkray-poll-after-ms")),
    };
  }

  /**
   * Quote → check → create → wait, in one call. **Paid.** Always guarded (see
   * {@link createGuardedTask}); pass `maxCostUsd` to set a ceiling and `confirm` to ask a human.
   * Resolves with the succeeded task; `failed` / `expired` / `canceled` raise
   * `SparkRayTaskFailedError`, and a local timeout raises `SparkRayWaitTimeoutError` with the ID.
   *
   * Once the task is accepted, whatever this throws carries `taskId` and `idempotencyKey`: a lost
   * connection, a 401, a failing callback, or an abort. An abort or a callback error is thrown as a
   * new error of the same class, with yours as its `cause`.
   */
  async run(payload: Omit<CreateTaskInput, "expectedCost">, options: RunTaskOptions = {}): Promise<TaskRecord> {
    validateWaitOptions(options);
    const startedAt = this.now();
    const { task } = await this.createGuardedTask(payload, {
      ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
      ...(options.confirm === undefined ? {} : { confirm: options.confirm }),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      signal: options.signal,
    });
    try {
      if (options.onAccepted) {
        const accepted = task;
        const guard = deadlineSignal(
          options.timeoutMs === undefined ? DEFAULT_WAIT_TIMEOUT_MS : options.timeoutMs - (this.now() - startedAt),
          options.signal,
          () => new SparkRayWaitTimeoutError(accepted.taskId, options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        );
        try {
          await waitForCallback(() => options.onAccepted!(accepted), guard.signal);
        } finally {
          guard.dispose();
        }
      }
      let timeoutMs: number | undefined;
      if (options.timeoutMs !== undefined) {
        timeoutMs = options.timeoutMs - (this.now() - startedAt);
        if (timeoutMs <= 0) throw new SparkRayWaitTimeoutError(task.taskId, options.timeoutMs);
      }
      return await this.waitForTask(task.taskId, {
        ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
        ...(options.maxIntervalMs === undefined ? {} : { maxIntervalMs: options.maxIntervalMs }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(options.onUpdate === undefined ? {} : { onUpdate: options.onUpdate }),
        signal: options.signal,
        throwOnFailure: true,
      });
    } catch (error) {
      throw afterAcceptance(error, task, options.signal);
    }
  }

  /* ------------------------------------------------------------------------------- streaming */

  /**
   * Stream a text model (`POST /api/v1/jobs/stream`). **Paid, never retried** - a retry would be a
   * second paid request. Errors before the stream starts raise the usual typed API errors; an
   * `error` inside the stream raises `SparkRayStreamError`; an end without `[DONE]` raises
   * `SparkRayStreamInterruptedError` with the partial text and task ID.
   */
  async streamTask(payload: StreamTaskInput, options: StreamTaskOptions = {}): Promise<TaskStream> {
    const key = this.requireKey();
    const path = "/api/v1/jobs/stream";
    const idempotencyKey =
      options.idempotencyKey === undefined ? undefined : this.idempotencyKey(options.idempotencyKey);
    return await openTaskStream({
      url: `${this.origin}${path}`,
      headers: {
        Accept: "text/event-stream",
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "User-Agent": `SparkRay-Devkit/${SDK_VERSION}`,
        ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
      },
      body: JSON.stringify({ model: requireIdentifier(payload.model, "model"), input: payload.input ?? {} }),
      transport: this.transport,
      timeoutMs: this.timeoutMs,
      signal: options.signal,
      toError: (response: Response, text: string) =>
        this.errorFromResponse(response, text, {
          surface: "job",
          path,
          method: "POST",
          capability: "run_models",
        }),
      networkError: (cause: unknown) =>
        new SparkRayTransportError(this.networkFailureMessage(), {
          cause: cause instanceof Error ? cause : undefined,
        }),
    });
  }

  /* --------------------------------------------------------------------------------- uploads */

  createUploadUrl(
    contentType: UploadContentType,
    bytes: number,
    options: RequestOptions = {},
  ): Promise<UploadTicket> {
    return this.apiRequest<UploadTicket>("POST", "/common/upload-url", {
      surface: "job",
      body: { contentType, bytes },
      signal: options.signal,
      capability: "run_models",
    });
  }

  commitUploadedFile(fileId: string, options: RequestOptions = {}): Promise<UploadedFile> {
    const id = encodeURIComponent(requireIdentifier(fileId, "fileId"));
    return this.apiRequest<UploadedFile>("POST", `/files/${id}/commit`, {
      surface: "job",
      retryable: true,
      signal: options.signal,
      capability: "run_models",
    });
  }

  /**
   * Import a remote file (`POST /api/v1/files/import`); returns the same shape as a commit.
   * `url` must be a direct public HTTP(S) URL - a bare repository ID is not accepted. `token` is
   * accepted only when the URL host is `huggingface.co` (it is used for that one download and not
   * stored); a token with any other host is rejected.
   */
  importFile(input: ImportFileInput, options: RequestOptions = {}): Promise<UploadedFile> {
    return this.apiRequest<UploadedFile>("POST", "/files/import", {
      surface: "job",
      body: {
        url: requireIdentifier(input.url, "url"),
        ...(input.token === undefined ? {} : { token: input.token }),
      },
      signal: options.signal,
      capability: "run_models",
    });
  }

  /**
   * Ticket → PUT the bytes with exactly the returned headers → commit. If the PUT itself fails on
   * the network or with a 5xx, the whole ticket flow is restarted once.
   */
  async uploadBytes(data: Uint8Array, options: UploadBytesOptions): Promise<UploadedFile> {
    for (let attempt = 0; ; attempt += 1) {
      const ticket = await this.createUploadUrl(options.contentType, data.byteLength, options);
      if (data.byteLength > ticket.maxBytes)
        throw new SparkRayUploadError("file exceeds the upload ticket size limit", 413);
      let response: Response;
      try {
        ({ response } = await this.fetchWithRetry(
          ticket.uploadUrl,
          { method: ticket.method, headers: ticket.headers, body: Uint8Array.from(data).buffer },
          false,
          options.signal,
          this.uploadTimeoutMs,
        ));
      } catch (error) {
        if (options.signal?.aborted || attempt >= 1 || !(error instanceof SparkRayTransportError)) {
          throw error;
        }
        continue;
      }
      if (!response.ok) {
        if (response.status >= 500 && attempt < 1) continue;
        throw new SparkRayUploadError(
          `presigned upload failed with HTTP ${response.status}`,
          response.status,
        );
      }
      return this.commitUploadedFile(ticket.fileId, options);
    }
  }

  async uploadFile(filePath: string, options: UploadFileOptions = {}): Promise<UploadedFile> {
    const data = await readFile(filePath);
    return this.uploadBytes(data, {
      contentType: options.contentType ?? inferContentType(filePath),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  async uploadBase64(value: string, options: UploadFileOptions = {}): Promise<UploadedFile> {
    const media = decodeBase64Media(value, options.contentType);
    return this.uploadBytes(media.data, { contentType: media.contentType, signal: options.signal });
  }

  /**
   * A short-lived signed URL for one output file. Never persist it or print it into logs. A 410
   * (`SparkRayGoneError`) means the output is no longer available. Needs `read_tasks`.
   */
  createDownloadUrl(
    taskId: string,
    key?: string,
    options: RequestOptions & { download?: boolean | undefined } = {},
  ): Promise<DownloadTicket> {
    return this.apiRequest<DownloadTicket>("POST", "/common/download-url", {
      surface: "job",
      body: {
        taskId: requireIdentifier(taskId, "taskId"),
        ...(key === undefined ? {} : { key }),
        ...(options.download === undefined ? {} : { download: options.download }),
      },
      signal: options.signal,
      capability: "read_tasks",
    });
  }

  /* -------------------------------------------------------------------------------- internals */

  private idempotencyKey(supplied: string | undefined, maxLength = 255): string {
    const key =
      supplied === undefined
        ? this.generateIdempotencyKey()
        : requireIdentifier(supplied, "idempotencyKey");
    if (key.length > maxLength) {
      throw new TypeError(`idempotencyKey must be at most ${maxLength} characters`);
    }
    return key;
  }

  private requireKey(): string {
    if (!this.apiKey)
      throw new TypeError("SPARKRAY_API_KEY is required for authenticated API operations");
    return this.apiKey;
  }

  private async probe(path: ProbeResult["path"], signal?: AbortSignal): Promise<ProbeResult> {
    try {
      const { response, text } = await this.fetchWithRetry(
        `${this.serviceOrigin}${path}`,
        { method: "GET", headers: { Accept: "application/json, text/plain;q=0.9" } },
        true,
        signal,
      );
      const body = text.trim().slice(0, 512);
      return { path, ok: response.ok, status: response.status, body };
    } catch (error) {
      if (signal?.aborted) throw error;
      return {
        path,
        ok: false,
        status: 0,
        body: "",
        error: error instanceof Error ? error.message : "unknown probe error",
      };
    }
  }

  private async apiRequest<T>(
    method: HttpMethod,
    path: string,
    configuration: RequestConfiguration,
  ): Promise<T> {
    return (await this.apiCall<T>(method, path, configuration)).data;
  }

  private async apiCall<T>(
    method: HttpMethod,
    path: string,
    configuration: RequestConfiguration,
  ): Promise<ApiResult<T>> {
    const key = this.requireKey();
    const fullPath = `${configuration.surface === "job" ? "/api/v1" : "/v1"}${path}`;
    const { response, text } = await this.fetchWithRetry(
      `${this.origin}${fullPath}`,
      {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${key}`,
          "User-Agent": `SparkRay-Devkit/${SDK_VERSION}`,
          ...(configuration.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...configuration.headers,
        },
        ...(configuration.body === undefined ? {} : { body: JSON.stringify(configuration.body) }),
      },
      configuration.retryable ?? false,
      configuration.signal,
      configuration.timeoutMs,
      configuration.trace,
    );
    return this.parseResponse<T>(response, text, {
      surface: configuration.surface,
      path: fullPath,
      method,
      capability: configuration.capability,
      quote: configuration.quote,
    });
  }

  private parseResponse<T>(
    response: Response,
    text: string,
    context: {
      surface: Surface;
      path: string;
      method: string;
      capability?: string | undefined;
      quote?: boolean | undefined;
    },
  ): ApiResult<T> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.observe(response, context, undefined);
      throw notFromTheApi("API response was not valid JSON", response, text, this.now(), this.proxyHint());
    }
    const record = asRecord(parsed);
    const headerRequestId =
      response.headers.get("x-sparkray-request-id") ?? response.headers.get("x-request-id") ?? undefined;
    const requestId =
      typeof record?.request_id === "string" ? record.request_id : headerRequestId || undefined;
    this.observe(response, context, requestId);
    if (!record) {
      throw notFromTheApi("API response was not a JSON object", response, text, this.now(), this.proxyHint());
    }
    if (!response.ok || (context.surface === "job" && record.code !== 200)) {
      throw this.errorFromRecord(response, record, text, { ...context, requestId });
    }
    if (context.surface === "job") {
      if (!("data" in record)) {
        throw new SparkRayApiError("successful API response omitted data", {
          status: response.status,
          code: 200,
          ...(requestId === undefined ? {} : { requestId }),
          dialect: "job",
        });
      }
      return { data: record.data as T, requestId, status: response.status, headers: response.headers };
    }
    return { data: record as T, requestId, status: response.status, headers: response.headers };
  }

  /** Turn a non-success response body (either dialect, or a foreign one) into a typed error. */
  private errorFromResponse(
    response: Response,
    text: string,
    context: { surface: Surface; path: string; method: string; capability?: string | undefined },
  ): SparkRayApiError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return notFromTheApi("API response was not valid JSON", response, text, this.now(), this.proxyHint());
    }
    const record = asRecord(parsed);
    if (!record) {
      return notFromTheApi("API response was not a JSON object", response, text, this.now(), this.proxyHint());
    }
    const headerRequestId =
      response.headers.get("x-sparkray-request-id") ?? response.headers.get("x-request-id") ?? undefined;
    const requestId =
      typeof record.request_id === "string" ? record.request_id : headerRequestId || undefined;
    return this.errorFromRecord(response, record, text, { ...context, requestId });
  }

  private errorFromRecord(
    response: Response,
    record: Record<string, unknown>,
    text: string,
    context: {
      requestId: string | undefined;
      capability?: string | undefined;
      quote?: boolean | undefined;
    },
  ): SparkRayApiError {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), this.now());
    const rateLimitLimit = parseIntegerHeader(response.headers.get("x-ratelimit-limit"));
    const rateLimitRemaining = parseIntegerHeader(response.headers.get("x-ratelimit-remaining"));
    const common = {
      status: response.status,
      ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
      ...(retryAfterMs === undefined ? {} : { retryAfterSeconds: retryAfterMs / 1_000 }),
      ...(rateLimitLimit === undefined ? {} : { rateLimitLimit }),
      ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
      ...(context.capability === undefined ? {} : { capability: context.capability }),
    };
    const unified = asRecord(record.error);
    if (unified && typeof unified.message === "string") {
      return createApiError(
        unified.message || `request failed with HTTP ${response.status}`,
        {
          ...common,
          ...(typeof unified.code === "string" ? { code: unified.code } : {}),
          ...(typeof unified.type === "string" ? { type: unified.type } : {}),
          dialect: "unified",
        },
        { quote: context.quote },
      );
    }
    const code = typeof record.code === "number" ? record.code : undefined;
    /* Parsing is not the test; authorship is. An intermediary that speaks JSON gets this far with
       a valid object that simply is not ours. */
    if (code === undefined && typeof record.msg !== "string") {
      return notFromTheApi(
        "API response was not a SparkRay response",
        response,
        text,
        this.now(),
        this.proxyHint(),
      );
    }
    const reason = failureReason(record.data);
    return createApiError(
      typeof record.msg === "string" && record.msg
        ? record.msg
        : `request failed with HTTP ${response.status}`,
      {
        ...common,
        ...(code === undefined ? {} : { code }),
        ...(reason === undefined ? {} : { reason }),
        dialect: "job",
      },
      { quote: context.quote },
    );
  }

  private observe(
    response: Response,
    context: { path: string; method: string },
    requestId: string | undefined,
  ): void {
    if (!this.onResponse) return;
    const rateLimitLimit = parseIntegerHeader(response.headers.get("x-ratelimit-limit"));
    const rateLimitRemaining = parseIntegerHeader(response.headers.get("x-ratelimit-remaining"));
    try {
      void Promise.resolve(
        this.onResponse({
          method: context.method,
          path: context.path,
          status: response.status,
          ...(requestId === undefined ? {} : { requestId }),
          ...(rateLimitLimit === undefined ? {} : { rateLimitLimit }),
          ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
        }),
      ).catch(() => {
        /* An asynchronous observability failure must not interrupt the business request. */
      });
    } catch {
      /* Observability code must never hide an accepted task or trigger a duplicate call. */
    }
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    retryable: boolean,
    signal?: AbortSignal,
    timeoutMs?: number,
    trace?: SubmissionTrace,
  ): Promise<{ response: Response; text: string }> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const result = await this.fetchAttempt(url, init, signal, timeoutMs, trace);
        const { response, text } = result;
        if (!retryable || !RETRYABLE_STATUSES.has(response.status) || attempt === this.maxRetries) {
          return result;
        }
        // "Too many active tasks" clears only when a running task finishes: surface it at once.
        if (response.status === 429 && bodySaysConcurrencyLimit(text)) return result;
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now());
        // Never sleep longer than the Retry-After ceiling: hand the error back instead.
        if (retryAfter !== undefined && retryAfter > this.maxRetryAfterMs) return result;
        await this.sleep(this.retryDelay(attempt, retryAfter), signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        if (!retryable || attempt === this.maxRetries) throw error;
        await this.sleep(this.retryDelay(attempt), signal);
      }
    }
    throw new SparkRayTransportError(this.networkFailureMessage(), {
      cause: lastError instanceof Error ? lastError : undefined,
    });
  }

  private async fetchAttempt(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
    timeoutMs: number = this.timeoutMs,
    trace?: SubmissionTrace,
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new SparkRayTimeoutError(timeoutMs)), timeoutMs);
    let inFlight = false;
    try {
      if (signal?.aborted) controller.abort(signal.reason);
      controller.signal.throwIfAborted();
      inFlight = true;
      if (trace) trace.attempts += 1;
      const response = await this.transport(url, { ...init, signal: controller.signal });
      trace?.accepted(response);
      const text = await readResponseText(
        response,
        controller.signal,
        () => new SparkRayTransportError(`API response exceeded ${MAX_API_RESPONSE_BYTES} bytes`),
      );
      trace?.answered(response.status);
      return { response, text };
    } catch (error) {
      if (trace && inFlight) trace.unknown = true;
      if (signal?.aborted) {
        throw abortError(signal);
      }
      if (controller.signal.reason instanceof SparkRayTimeoutError) throw controller.signal.reason;
      if (error instanceof SparkRayTransportError) throw error;
      throw new SparkRayTransportError(this.networkFailureMessage(), {
        cause: error instanceof Error ? error : undefined,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Only the runtime's own fetch can be ignoring a proxy. A caller that passed its own fetch may
   * route through one already, and would be told to fix something that is not broken.
   */
  private proxyHint(): string | undefined {
    return this.platformFetch ? unusedProxyHint() : undefined;
  }

  private networkFailureMessage(): string {
    const hint = this.proxyHint();
    return hint === undefined ? "network request failed" : `network request failed. ${hint}`;
  }

  /** Apply ±25% jitter after clamping so capped intervals stay spread across clients. */
  private pollJitter(baseMs: number): number {
    return Math.max(1, Math.round(baseMs * (0.75 + this.random() * 0.5)));
  }

  /** Apply positive jitter (+0..maxFraction) so clients never wake earlier than requested. */
  private positiveJitter(baseMs: number, maxFraction: number): number {
    if (baseMs <= 0) return 0;
    return Math.round(baseMs * (1 + this.random() * maxFraction));
  }

  /** Exponential backoff with jitter, capped; a server `Retry-After` gets +0..25% positive jitter. */
  private retryDelay(attempt: number, retryAfter?: number): number {
    if (retryAfter !== undefined) return this.positiveJitter(retryAfter, 0.25);
    const exponential = this.retryBaseDelayMs * 2 ** attempt;
    const jitter = 0.75 + this.random() * 0.5;
    return Math.min(Math.round(exponential * jitter), this.maxRetryDelayMs);
  }
}

/** Kept well under the response limit: a diagnostic, not a copy of whatever the edge served. */
const RETAINED_BODY_LIMIT = 512;

/**
 * Build the error for a reply that was not written by the platform. The lead sentence is the one
 * the reader can act on: something between this client and the API answered instead.
 */
function notFromTheApi(
  reason: string,
  response: Response,
  text: string,
  now: number,
  proxyHint?: string,
): SparkRayApiError {
  const described = describeForeignBody(text);
  const quoted = `${described}${/[.!?]"?$/.test(described) ? "" : "."}`;
  const sentences =
    response.status === 403
      ? [
          "Refused before reaching SparkRay (HTTP 403). The service is not offered in every" +
            " region: https://sparkray.ai/legal/terms.",
          `A proxy, gateway or CDN edge answered instead - ${quoted}`,
          ...(proxyHint === undefined ? [] : [proxyHint]),
        ]
      : [
          `${reason} (HTTP ${response.status}): ${quoted}`,
          "Every SparkRay response is JSON, so something between this client and the" +
            " API answered instead.",
        ];
  const body = text.trim().slice(0, RETAINED_BODY_LIMIT);
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now);
  return new SparkRayApiError(sentences.join(" "), {
    status: response.status,
    dialect: "foreign",
    ...(retryAfterMs === undefined ? {} : { retryAfterSeconds: retryAfterMs / 1_000 }),
    ...(body === "" ? {} : { responseBody: body }),
  });
}

export type { TaskStream };
