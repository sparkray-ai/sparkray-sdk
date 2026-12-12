import { basename } from "node:path";

import { requireIdentifier } from "./identifiers.js";
import type {
  Asset,
  AssetDeleted,
  AssetList,
  CreateAssetInput,
  CreateAssetOptions,
  ListAssetsOptions,
  RequestOptions,
  SaveAssetFileOptions,
  UpdateAssetInput,
  UploadedFile,
  UploadFileOptions,
} from "./types.js";

/** Prefix of a saved asset's stable reference, as in `sparkray://a/ast_…`. */
export const ASSET_URI_PREFIX = "sparkray://a/";

const ASSET_NAME_MAX_CHARS = 120;

/** One authenticated JSON call, as the client performs it. */
export type AssetApiRequest = <T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  configuration: {
    body?: unknown;
    headers?: Record<string, string> | undefined;
    retryable?: boolean;
    signal?: AbortSignal | undefined;
  },
) => Promise<T>;

/** What the asset namespace needs from the client that owns it. */
export interface AssetTransport {
  request: AssetApiRequest;
  uploadFile: (filePath: string, options: UploadFileOptions) => Promise<UploadedFile>;
  generateIdempotencyKey: () => string;
}

/**
 * Accept either the bare id (`ast_…`) or the reference you put in model inputs
 * (`sparkray://a/ast_…`), so a value copied from either place works.
 */
function bareAssetId(value: string): string {
  const trimmed = requireIdentifier(value, "assetId");
  return trimmed.startsWith(ASSET_URI_PREFIX)
    ? requireIdentifier(trimmed.slice(ASSET_URI_PREFIX.length), "assetId")
    : trimmed;
}

function assetPath(value: string): string {
  return `/assets/${encodeURIComponent(bareAssetId(value))}`;
}

/** Cut on code points, not UTF-16 units, so a name never ends in half an emoji. */
function defaultAssetName(filePath: string): string | undefined {
  const name = basename(filePath).trim();
  if (!name) return undefined;
  return Array.from(name).slice(0, ASSET_NAME_MAX_CHARS).join("");
}

/**
 * The asset library of the key's workspace. Files are kept until they are deleted, each with a
 * stable `sparkray://a/<id>` reference that works in media fields of task inputs. Reading needs the
 * `read_assets` permission; saving, renaming and deleting need `manage_assets`.
 *
 * Reach it as `client.assets`; it is not meant to be constructed directly. Each asset carries a
 * short-lived signed `url`: store `uri`, never `url`.
 *
 * Every method returns a promise; invalid arguments reject it rather than throwing synchronously.
 */
export class SparkRayAssets {
  readonly #transport: AssetTransport;

  constructor(transport: AssetTransport) {
    this.#transport = transport;
  }

  /**
   * Save a task output or a committed upload to the library. Saving the same source again returns
   * the asset you already have (`existing: true`) and uses no extra space, which also makes the
   * automatic retry safe. An `Idempotency-Key` is sent too (generated when omitted).
   */
  async create(input: CreateAssetInput, options: CreateAssetOptions = {}): Promise<Asset> {
    const idempotencyKey =
      options.idempotencyKey === undefined
        ? this.#transport.generateIdempotencyKey()
        : requireIdentifier(options.idempotencyKey, "idempotencyKey");
    return await this.#transport.request<Asset>("POST", "/assets", {
      body: input,
      headers: { "Idempotency-Key": idempotencyKey },
      retryable: true,
      signal: options.signal,
    });
  }

  /** Every matching asset in one response (the list is not paginated), plus usage and limits. */
  async list(options: ListAssetsOptions = {}): Promise<AssetList> {
    const query = new URLSearchParams();
    if (options.kind !== undefined) query.set("kind", options.kind);
    if (options.source !== undefined) query.set("source", options.source);
    if (options.q !== undefined) query.set("q", options.q);
    if (options.favorite !== undefined) query.set("favorite", String(options.favorite));
    for (const field of ["model", "tag"] as const) {
      const value = options[field];
      if (value === undefined) continue;
      const values: readonly string[] = typeof value === "string" ? [value] : value;
      for (const item of values) query.append(field, item);
    }
    if (options.sort !== undefined) query.set("sort", options.sort);
    return await this.#transport.request<AssetList>(
      "GET",
      `/assets${query.size ? `?${query}` : ""}`,
      {
        retryable: true,
        signal: options.signal,
      },
    );
  }

  /** Every matching asset, one at a time. */
  async *listAll(options: ListAssetsOptions = {}): AsyncGenerator<Asset, void, undefined> {
    const page = await this.list(options);
    yield* page.items;
  }

  /** One asset with a fresh signed `url`. Accepts `ast_…` or `sparkray://a/ast_…`. 410 when its file is gone. */
  async get(assetId: string, options: RequestOptions = {}): Promise<Asset> {
    return await this.#transport.request<Asset>("GET", assetPath(assetId), {
      retryable: true,
      signal: options.signal,
    });
  }

  /**
   * Rename an asset, mark or unmark it as a favorite, replace its tags, or any mix. Only the
   * fields you pass change; the `uri` stays the same and repeating the request is safe.
   */
  async update(id: string, input: UpdateAssetInput, options: RequestOptions = {}): Promise<Asset> {
    const body: { name?: string; favorite?: boolean; tags?: string[] } = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.favorite !== undefined) body.favorite = input.favorite;
    if (input.tags !== undefined) body.tags = [...input.tags];
    if (body.name === undefined && body.favorite === undefined && body.tags === undefined) {
      throw new TypeError("update needs a name, a favorite flag, tags, or a mix");
    }
    return await this.#transport.request<Asset>("PATCH", assetPath(id), {
      body,
      retryable: true,
      signal: options.signal,
    });
  }

  /**
   * Delete an asset. It disappears at once and its `uri` stops working in new requests. An unknown
   * or already deleted asset answers 404 (`SparkRayNotFoundError`).
   */
  async delete(assetId: string, options: RequestOptions = {}): Promise<AssetDeleted> {
    return await this.#transport.request<AssetDeleted>("DELETE", assetPath(assetId), {
      retryable: true,
      signal: options.signal,
    });
  }

  /**
   * Upload a local file and save it to the library in one call.
   *
   * Uploads go through the same flow as `client.uploadFile`, so its type and size limits apply.
   * Every call uploads again, so there is no idempotency key to pass: the save step uses a fresh
   * one for its own retries.
   */
  async uploadFile(filePath: string, options: SaveAssetFileOptions = {}): Promise<Asset> {
    const uploaded = await this.#transport.uploadFile(filePath, {
      ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const name = options.name ?? defaultAssetName(filePath);
    return this.create(
      { source: "upload", fileId: uploaded.fileId, ...(name === undefined ? {} : { name }) },
      { signal: options.signal },
    );
  }
}
