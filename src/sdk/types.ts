import type { components } from "../generated/openapi.js";

type LibrarySchemas = components["schemas"];
export type PromptEnhanceOffer = LibrarySchemas["PromptEnhanceOffer"];
export type AssetsUsage = LibrarySchemas["AssetsUsage"];
export type AssetEntity = LibrarySchemas["AssetEntity"];
export type AssetEntityList = LibrarySchemas["AssetEntityList"];
export type EnhancedPrompt = LibrarySchemas["EnhancedPrompt"];
type RewriteOptions = Omit<LibrarySchemas["EnhancePromptInput"], "task" | "prompt">;
export type EnhancePromptInput = {
  prompt: string;
  taskType?: LibrarySchemas["EnhancePromptInput"]["task"];
} & { [K in keyof RewriteOptions]?: RewriteOptions[K] | undefined };
export interface ListAssetEntitiesOptions extends RequestOptions {
  kind?: AssetEntity["kind"];
  cursor?: string;
  limit?: number;
}

/* Types below normalize the two task surfaces. Single-surface library and rewrite types above
   use the generated contract directly. Money is always a decimal USD string. */

/** `queued` | `running` | `succeeded` | `failed` | `expired` | `canceled`. */
export type TaskState = "queued" | "running" | "succeeded" | "failed" | "expired" | "canceled";

/**
 * `present`: content is stored. `expired`: removed by the retention schedule. `purged`: removed
 * with a purge call.
 */
export type TaskContentState = "present" | "expired" | "purged";

/** One output file as read by {@link collectOutputFiles}. Every field is optional. */
export interface OutputFile {
  /** Output key accepted by `createDownloadUrl`. */
  key?: string | undefined;
  /** Short-lived URL. Never persist it or write it to logs. */
  url?: string | undefined;
  expiresAt?: string | undefined;
  mime?: string | undefined;
  role?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
  pending?: boolean | undefined;
  unavailable?: boolean | undefined;
}

/** @deprecated Use {@link OutputFile}. */
export type TaskOutputAsset = OutputFile;

export interface TaskRetention {
  outputsExpireAt?: string | undefined;
  promptsExpireAt?: string | undefined;
  source?: string | undefined;
}

/**
 * One task, as `GET /v1/tasks/{id}` returns it.
 *
 * - `cost` is the reservation while `settled` is false and the final charge once it is true.
 * - Terminal (`succeeded`, `failed`, `expired`, `canceled`) and "files downloadable" are separate
 *   facts: check `output` and `contentState`.
 * - `errorCode: "review_pending"` on a non-terminal task means the submission is being verified.
 *   The task exists: keep the ID, keep polling, never resubmit.
 * - `output` is model-specific JSON; see {@link collectOutputFiles} for a shape-tolerant reader.
 */
export interface TaskRecord {
  taskId: string;
  model: string;
  state: TaskState;
  cost?: string | undefined;
  settled?: boolean | undefined;
  createdAt?: string | undefined;
  deadlineAt?: string | undefined;
  completedAt?: string | undefined;
  contentState?: TaskContentState | undefined;
  retention?: TaskRetention | undefined;
  input?: Record<string, unknown> | undefined;
  output?: unknown;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
  sourceTaskId?: string | undefined;
  purgedAt?: string | undefined;
  contentRemovedBy?: "user" | "system" | (string & {}) | undefined;
}

/**
 * An accepted task create (or retry), normalized across surfaces.
 *
 * `estimatedCost` is the amount reserved, not the final charge. `pendingVerification` is true when
 * the submission is being verified: the task exists, so keep `taskId` and poll - never resubmit.
 * `idempotencyKey` is the key that was sent; keep it to replay the same create safely.
 */
export interface CreatedTask {
  taskId: string;
  model?: string | undefined;
  state: TaskState;
  estimatedCost?: string | undefined;
  createdAt?: string | undefined;
  sourceTaskId?: string | undefined;
  pendingVerification: boolean;
  idempotencyKey: string;
  requestId?: string | undefined;
}

/** @deprecated Use {@link CreatedTask}. */
export type CreateTaskResult = CreatedTask;
/** @deprecated Use {@link CreatedTask}; a retry is a new task with `sourceTaskId` set. */
export type RetryTaskResult = CreatedTask;

/** @deprecated Use {@link TaskRecord}; list rows and single reads share one shape. */
export type TaskListItem = TaskRecord;

/** One page of tasks, newest first. */
export interface TaskList {
  items: TaskRecord[];
  hasMore: boolean;
  /** Pass unchanged as `cursor` for the next page; absent on the last page. */
  nextCursor?: string | undefined;
}

export interface PurgeTaskResult {
  taskId: string;
  contentState: "purged";
  contentRemovedBy?: string | undefined;
  purgedAt?: string | undefined;
  billingRetained?: boolean | undefined;
  mediaDeletionPending?: boolean | undefined;
}

/**
 * A price estimate from `POST /api/v1/jobs/quote`. It reserves nothing, creates nothing and is not
 * a locked price. Use {@link evaluateQuote} to decide whether it is usable.
 */
export interface TaskQuote {
  serverTime?: string | undefined;
  model?: string | undefined;
  /** The amount that would be reserved for this exact input. */
  amountUsd?: string | undefined;
  /** Same value as `amountUsd` (older name). */
  amount?: string | undefined;
  currency?: string | undefined;
  unit?: string | undefined;
  quantity?: string | undefined;
  priceType?: string | undefined;
  billingMode?: string | undefined;
  variant?: string | undefined;
  unitPrice?: string | undefined;
  unitAmount?: string | undefined;
  /** Present only for some models. */
  expectedAmountUsd?: string | undefined;
  /** Worst case, present only for some models. */
  maxAmountUsd?: string | undefined;
  /** Present while a time-limited price applies. */
  regularAmountUsd?: string | undefined;
  offerLabel?: string | undefined;
  offerPercent?: string | undefined;
  offerEndsAt?: string | undefined;
  billingRoutes?: string[] | undefined;
  [field: string]: unknown;
}

/** The outcome of {@link evaluateQuote}: a quote that may be used as a price. */
export interface QuoteCheck {
  /** `amountUsd` (or `amount`) exactly as quoted; send it as `expectedCost`. */
  amountUsd: string;
  /** `max(amountUsd, maxAmountUsd)` when `maxAmountUsd` is usable, else `amountUsd`. */
  worstCaseUsd: string;
  amountNanos: bigint;
  worstCaseNanos: bigint;
  /** The ceiling that was checked, normalized, when one was given. */
  maxCostUsd?: string | undefined;
}

export interface Balance {
  /** Same as `available`. */
  balance: string;
  available: string;
  held: string;
  currency: string;
}

export interface UsageReport {
  from: string;
  to: string;
  timeZone: string;
  totalCalls: number;
  totalSpend: string;
  pendingCalls: number;
  heldUsd: string;
  days: Array<Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  origins: Array<Record<string, unknown>>;
  keys: Array<Record<string, unknown>>;
}

/** One entry of `GET /v1/models`: an ID only - no price, no schema. */
export interface ModelId {
  id: string;
  object: "model";
  created?: number | undefined;
  owned_by?: string | undefined;
  modality?: string | undefined;
  tasks?: string[] | undefined;
}

export interface ModelIdList {
  object: "list";
  data: ModelId[];
}

/** One catalog row from `GET /api/v1/models` (prices included). Fields beyond `model` vary. */
export interface ApiModel {
  model?: string | undefined;
  slug?: string | undefined;
  modality?: string | undefined;
  [field: string]: unknown;
}

/** `GET /api/v1/models` returns the catalog rows; their exact layout is model-catalog specific. */
export interface ModelList {
  items?: ApiModel[] | undefined;
  [field: string]: unknown;
}

/**
 * Media type of an upload, e.g. `image/png`. The server does not restrict it at upload time;
 * whether a model accepts the file is decided when the task input is validated.
 */
export type UploadContentType = string;

export interface UploadTicket {
  fileId: string;
  key?: string | undefined;
  uploadUrl: string;
  method: string;
  headers: Record<string, string>;
  expiresAt?: string | undefined;
  maxBytes: number;
}

/** A committed upload. Put `uri` (`sparkray://f/…`) into task `input`. Uploads are temporary. */
export interface UploadedFile {
  fileId: string;
  status: string;
  bytes: number;
  contentType: string;
  sha256?: string | undefined;
  uri: string;
  expiresAt?: string | undefined;
}

/** A short-lived signed URL. Never persist it or write it to logs. */
export interface DownloadTicket {
  key: string;
  url: string;
  expiresAt: string;
}

export interface CreateTaskInput {
  model: string;
  input?: Record<string, unknown> | undefined;
  /** Public HTTPS URL that receives `task.succeeded` / `task.failed`. */
  webhookUrl?: string | undefined;
  /** @deprecated Older name of `webhookUrl`; sent as `webhookUrl`. */
  callBackUrl?: string | undefined;
  /**
   * Decimal USD. When the reservation would be higher the server refuses (409) and creates
   * nothing. {@link SparkRayClient.run} sets it from the quote for you.
   */
  expectedCost?: string | undefined;
}

export interface QuoteTaskInput {
  model: string;
  input?: Record<string, unknown> | undefined;
}

export interface ListModelsOptions {
  modality?: string | undefined;
  provider?: string | undefined;
  task?: string | undefined;
  search?: string | undefined;
  includeSchema?: boolean | undefined;
  includeExamples?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface RequestOptions {
  signal?: AbortSignal | undefined;
}

export interface ListTasksOptions extends RequestOptions {
  /** 1–100; the server defaults to 50. */
  limit?: number | undefined;
  /** Pass the previous page's `nextCursor` unchanged; never construct one. */
  cursor?: string | undefined;
  state?: TaskState | readonly TaskState[] | undefined;
  model?: string | readonly string[] | undefined;
  /** Inclusive, RFC 3339 or `YYYY-MM-DD` (UTC). */
  from?: string | undefined;
  /** Exclusive, RFC 3339 or `YYYY-MM-DD` (UTC). */
  to?: string | undefined;
  /** Exact task ID. */
  id?: string | undefined;
  /** Exact task or request ID. */
  q?: string | undefined;
}

export interface UsageOptions extends RequestOptions {
  /** UTC date, inclusive. */
  from?: string | undefined;
  /** UTC date, inclusive. */
  to?: string | undefined;
  model?: string | undefined;
  state?: string | undefined;
  origin?: string | undefined;
}

export interface ApiResponseMetadata {
  method: string;
  path: string;
  status: number;
  requestId?: string;
  rateLimitLimit?: number;
  rateLimitRemaining?: number;
}

export interface BillableRequestOptions extends RequestOptions {
  /**
   * Sent as `Idempotency-Key` (max 255 characters). One is generated per call when omitted and
   * reused for every automatic retry of that call. Pass your own to replay the same logical create
   * after a crash or an ambiguous outcome; a changed request always needs a new key.
   */
  idempotencyKey?: string | undefined;
}

export type CreateTaskOptions = BillableRequestOptions;

/** `Idempotency-Key` is at most 200 characters on retry. */
export interface RetryTaskOptions extends BillableRequestOptions {
  /** Positive decimal USD ceiling for the new task's reservation. */
  expectedCost?: string | undefined;
}

export interface WaitForTaskOptions extends RequestOptions {
  /**
   * Poll interval in milliseconds. When set without `maxIntervalMs`, polls at this fixed interval.
   * When set together with `maxIntervalMs`, starts at `intervalMs` and backs off progressively to
   * `maxIntervalMs`. When omitted, starts at 2 s and backs off progressively to 20 s.
   */
  intervalMs?: number | undefined;
  /**
   * Progressive poll interval ceiling in milliseconds (100–60000). Defaults to 20 s when
   * `intervalMs` is omitted.
   */
  maxIntervalMs?: number | undefined;
  /** Overall local wait. Defaults to the task's `deadlineAt` plus 60 s. */
  timeoutMs?: number | undefined;
  onUpdate?: ((task: TaskRecord) => void | Promise<void>) | undefined;
  /** Throw {@link SparkRayTaskFailedError} for `failed` / `expired` / `canceled`. Default false. */
  throwOnFailure?: boolean | undefined;
}

export interface SpendConfirmation {
  quote: TaskQuote;
  check: QuoteCheck;
}

export interface GuardOptions {
  /** Refuse when the worst-case quoted amount is above this decimal USD ceiling. */
  maxCostUsd?: string | number | undefined;
  /**
   * Called after the quote passed every check and before anything is created. Only a literal
   * `true` approves the spend; anything else (including a thrown error) blocks it.
   */
  confirm?: ((details: SpendConfirmation) => boolean | Promise<boolean>) | undefined;
}

export interface CreateGuardedTaskOptions extends GuardOptions, BillableRequestOptions {}

export interface GuardedTask {
  task: CreatedTask;
  quote: TaskQuote;
  check: QuoteCheck;
}

export interface RunTaskOptions
  extends GuardOptions,
    BillableRequestOptions,
    Omit<WaitForTaskOptions, "throwOnFailure"> {
  /**
   * Persist the task identity as soon as it is accepted; a local wait timeout does not cancel the
   * remote task.
   */
  onAccepted?: ((task: CreatedTask) => void | Promise<void>) | undefined;
}

/**
 * Where a batch row stands:
 * - `succeeded`: done; `task` holds the result.
 * - `failed`: the task ended `failed`, `expired` or `canceled`; see `task.state`.
 * - `accepted`: the task exists and is billed normally, but the wait for it stopped early.
 * - `unknown`: the create was sent and its answer was lost, so the task may exist.
 * - `refused`: this call's create was refused. An earlier run may still have made a task for the row.
 * - `not_started`: this call sent nothing.
 */
export type BatchRowStatus = "succeeded" | "failed" | "accepted" | "unknown" | "refused" | "not_started";

/** One row of a batch that did not finish cleanly. */
export interface BatchRow {
  /** Position in the input, from 0. */
  index: number;
  status: BatchRowStatus;
  /** The key of the row's latest attempt. */
  idempotencyKey: string;
  taskId?: string | undefined;
  /** The final record, for `succeeded` and `failed`. */
  task?: TaskRecord | undefined;
  error?: unknown;
}

export interface StreamTaskInput {
  model: string;
  input?: Record<string, unknown> | undefined;
}

export interface StreamTaskOptions extends RequestOptions {
  /** Optional `Idempotency-Key`. Streams are never retried by the SDK either way. */
  idempotencyKey?: string | undefined;
}

export interface ProbeResult {
  path: "/healthz" | "/readyz";
  /** Whether this probe answered 2xx. Judge usability by {@link ServiceStatus.operational}. */
  ok: boolean;
  /** A 404 on `/readyz` means this deployment does not expose that probe, not that it is unready. */
  status: number;
  body: string;
  error?: string;
}

export interface ServiceStatus {
  /** True when `/healthz` passes and `/readyz` passes or is absent (404). */
  operational: boolean;
  health: ProbeResult;
  readiness: ProbeResult;
  checkedAt: string;
}

export interface SparkRayClientOptions {
  /** Defaults to `SPARKRAY_API_KEY`. */
  apiKey?: string | undefined;
  /**
   * API origin, default `https://api.sparkray.ai` (or `SPARKRAY_API_BASE_URL`). A trailing
   * `/api/v1` or `/v1` is accepted and ignored, so older values keep working.
   */
  apiBaseUrl?: string | undefined;
  /** Origin for `getStatus` probes; defaults to the API origin (or `SPARKRAY_SERVICE_BASE_URL`). */
  serviceBaseUrl?: string | undefined;
  /** One API call. 1–120000, default 30000. */
  timeoutMs?: number;
  /** The upload leg that moves the bytes. 1–3600000, default 600000. */
  uploadTimeoutMs?: number;
  /** Automatic retries per call, 0–5, default 2. */
  maxRetries?: number;
  /** Exponential backoff base, default 500 ms. */
  retryBaseDelayMs?: number;
  /** Backoff cap, default 8000 ms. */
  maxRetryDelayMs?: number;
  /** A `Retry-After` longer than this surfaces the error instead of sleeping. Default 60000 ms. */
  maxRetryAfterMs?: number;
  fetch?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  random?: (() => number) | undefined;
  sleep?: ((milliseconds: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** Generates idempotency keys; defaults to `crypto.randomUUID`. */
  generateIdempotencyKey?: (() => string) | undefined;
  /**
   * Receives status and tracing metadata only - never the key, request body or media. Callback
   * errors don't change the request result.
   */
  onResponse?: ((metadata: ApiResponseMetadata) => void | Promise<void>) | undefined;
}

export interface UploadBytesOptions extends RequestOptions {
  contentType: UploadContentType;
}

export interface UploadFileOptions extends RequestOptions {
  contentType?: UploadContentType | undefined;
}

export interface ImportFileInput {
  url: string;
  token?: string | undefined;
}

/* ------------------------------------------------------------------ assets */

export type AssetKind = "image" | "video" | "audio";
export type AssetSource = "upload" | "task_output";

/** A saved asset. Store `uri` (`sparkray://a/…`), never the short-lived signed `url`. */
export interface Asset {
  id: string;
  uri: string;
  /** Short-lived signed URL; empty when signing failed. Never persist it. */
  url: string;
  urlExpiresAt?: string | undefined;
  name: string;
  kind: AssetKind;
  contentType: string;
  bytes: number;
  source: AssetSource;
  /** The task or upload the asset was saved from. */
  sourceId: string;
  favorite: boolean;
  tags: string[];
  /** Model that generated the asset; empty for uploads. */
  model: string;
  width?: number | undefined;
  height?: number | undefined;
  durationSeconds?: number | undefined;
  workspaceId?: string | undefined;
  canRename?: boolean | undefined;
  canDelete?: boolean | undefined;
  createdAt: string;
  /** True on create when the same source was already saved. */
  existing?: boolean | undefined;
}

/** Every matching asset in one response; the list is not paginated. */
export interface AssetList {
  items: Asset[];
  usage: { count: number; bytes: number };
  limits: { maxCount: number; maxBytes: number; maxFileBytes: number; nameMaxChars: number };
  /** Always null. */
  nextCursor?: null | undefined;
}

export interface AssetDeleted {
  id: string;
  deleted: true;
}

export interface CreateAssetCommon {
  /** Up to 120 characters. */
  name?: string | undefined;
}

/**
 * Exactly one source per request: an output of a task this key created (`key` is required when
 * the task has more than one output), or a committed upload (`fil_…`).
 */
export type CreateAssetInput =
  | (CreateAssetCommon & { source: "task_output"; taskId: string; key?: string | undefined })
  | (CreateAssetCommon & { source: "upload"; fileId: string });

export interface CreateAssetOptions extends RequestOptions {
  /** Sent as `Idempotency-Key`; generated when omitted and reused for automatic retries. */
  idempotencyKey?: string | undefined;
}

export type AssetSort = "recent" | "oldest" | "name" | "size";

export interface ListAssetsOptions extends RequestOptions {
  kind?: AssetKind | undefined;
  source?: AssetSource | undefined;
  /** Case-insensitive substring over name, model and tags. */
  q?: string | undefined;
  favorite?: boolean | undefined;
  /** One model, or several (repeated). */
  model?: string | readonly string[] | undefined;
  /** One tag, or several (repeated; all must match). */
  tag?: string | readonly string[] | undefined;
  /** Defaults to `recent`. */
  sort?: AssetSort | undefined;
}

/** What to change: `name` (1–120 characters), `favorite`, `tags` (replaces all tags), or any mix. */
export interface UpdateAssetInput {
  name?: string | undefined;
  favorite?: boolean | undefined;
  tags?: readonly string[] | undefined;
}

export interface SaveAssetFileOptions extends UploadFileOptions {
  /** Defaults to the file's base name, cut to 120 characters. */
  name?: string | undefined;
}
