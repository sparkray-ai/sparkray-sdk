import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ASSET_URI_PREFIX,
  SparkRayApiError,
  SparkRayClient,
  SparkRayGoneError,
  SparkRayNotFoundError,
  SparkRayPermissionError,
  type Asset,
} from "../src/index.js";

interface FetchCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

const API = "http://127.0.0.1:4011/api/v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function envelope(data: unknown): Response {
  return Response.json({ code: 200, msg: "success", data, request_id: "req_asset" });
}

function failure(
  status: number,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { code: status, msg: "refused by the asset library", request_id: "req_fail", ...extra },
    { status, headers },
  );
}

function scripted(responses: Array<Response | ((call: FetchCall) => Response)>): {
  calls: FetchCall[];
  fetch: typeof fetch;
} {
  const calls: FetchCall[] = [];
  const implementation: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const raw = init?.body;
    const call: FetchCall = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof raw === "string" ? JSON.parse(raw) : raw,
    };
    calls.push(call);
    const next = responses.shift();
    assert.ok(next, `unexpected request to ${url}`);
    return Promise.resolve(typeof next === "function" ? next(call) : next);
  };
  return { calls, fetch: implementation };
}

function client(fetchImplementation: typeof fetch, maxRetries = 0): SparkRayClient {
  return new SparkRayClient({
    apiKey: "sk_assets_secret",
    apiBaseUrl: API,
    serviceBaseUrl: "http://127.0.0.1:4011",
    fetch: fetchImplementation,
    maxRetries,
    sleep: () => Promise.resolve(),
  });
}

function asset(id = "ast_hero", overrides: Partial<Asset> = {}): Asset {
  return {
    id,
    uri: `${ASSET_URI_PREFIX}${id}`,
    url: "https://media.example/private?signature=fixture",
    urlExpiresAt: "2026-10-11T08:40:11Z",
    name: "Hero portrait",
    kind: "image",
    contentType: "image/png",
    bytes: 1843201,
    width: 1536,
    height: 1024,
    source: "task_output",
    sourceId: "sr_1",
    favorite: false,
    tags: [],
    model: "example/image-model",
    createdAt: "2026-10-11T08:20:11Z",
    ...overrides,
  };
}

function library(items: Asset[]): Record<string, unknown> {
  return {
    items,
    usage: { count: items.length, bytes: 4096 },
    limits: { maxCount: 200, maxBytes: 524288000, maxFileBytes: 104857600, nameMaxChars: 120 },
    nextCursor: null,
  };
}

void test("create posts the source and generates an Idempotency-Key when none is given", async () => {
  const mock = scripted([envelope(asset()), envelope(asset("ast_hero", { existing: true }))]);
  const assets = client(mock.fetch).assets;

  const saved = await assets.create({ source: "task_output", taskId: "sr_1", key: "out/0.png" });
  const again = await assets.create({ source: "task_output", taskId: "sr_1" });

  assert.equal(saved.uri, "sparkray://a/ast_hero");
  assert.equal(again.existing, true);
  assert.equal(mock.calls[0]?.url, `${API}/assets`);
  assert.equal(mock.calls[0]?.method, "POST");
  assert.deepEqual(mock.calls[0]?.body, { source: "task_output", taskId: "sr_1", key: "out/0.png" });
  assert.deepEqual(mock.calls[1]?.body, { source: "task_output", taskId: "sr_1" });
  const first = mock.calls[0]?.headers.get("idempotency-key") ?? "";
  const second = mock.calls[1]?.headers.get("idempotency-key") ?? "";
  assert.match(first, UUID);
  assert.match(second, UUID);
  // Counter-proof: a generated key is per call, never a constant that would replay the first save.
  assert.notEqual(first, second);
});

void test("create sends a caller-supplied Idempotency-Key unchanged and refuses a blank one", async () => {
  const mock = scripted([envelope(asset())]);
  const assets = client(mock.fetch).assets;

  await assets.create({ source: "upload", fileId: "fil_1", name: "Still" }, { idempotencyKey: "save-still-1" });
  assert.equal(mock.calls[0]?.headers.get("idempotency-key"), "save-still-1");
  assert.deepEqual(mock.calls[0]?.body, { source: "upload", fileId: "fil_1", name: "Still" });

  await assert.rejects(
    assets.create({ source: "upload", fileId: "fil_1" }, { idempotencyKey: "   " }),
    /idempotencyKey is required/,
  );
  assert.equal(mock.calls.length, 1, "a blank key must fail before any request is sent");
});

void test("a transport retry of create replays the same Idempotency-Key", async () => {
  const mock = scripted([failure(503), envelope(asset())]);
  await client(mock.fetch, 1).assets.create({ source: "upload", fileId: "fil_1" });

  assert.equal(mock.calls.length, 2);
  const keys = mock.calls.map((call) => call.headers.get("idempotency-key"));
  assert.match(keys[0] ?? "", UUID);
  assert.equal(keys[0], keys[1], "a retry with a new key could save the file twice");
});

void test("list encodes every contract filter and returns the whole library with usage and limits", async () => {
  const mock = scripted([envelope(library([asset()])), envelope(library([]))]);
  const assets = client(mock.fetch).assets;

  const page = await assets.list({
    kind: "image",
    source: "task_output",
    q: "hero portrait",
    favorite: false,
    model: ["example/a", "example/b"],
    tag: "cover",
    sort: "name",
  });
  await assets.list();

  assert.equal(page.items[0]?.id, "ast_hero");
  assert.equal(page.usage.count, 1);
  assert.equal(page.limits.nameMaxChars, 120);
  const url = new URL(mock.calls[0]?.url ?? "");
  assert.equal(url.pathname, "/api/v1/assets");
  assert.equal(url.searchParams.get("kind"), "image");
  assert.equal(url.searchParams.get("source"), "task_output");
  assert.equal(url.searchParams.get("q"), "hero portrait");
  // Counter-proof: `false` is a filter of its own ("not favorites"), so it must be sent, not dropped.
  assert.equal(url.searchParams.get("favorite"), "false");
  assert.deepEqual(url.searchParams.getAll("model"), ["example/a", "example/b"]);
  assert.deepEqual(url.searchParams.getAll("tag"), ["cover"]);
  assert.equal(url.searchParams.get("sort"), "name");
  assert.equal(mock.calls[1]?.url, `${API}/assets`, "no filters means no query string");
});

void test("listAll yields every asset of the single response", async () => {
  const mock = scripted([envelope(library([asset("ast_1"), asset("ast_2")]))]);
  const ids: string[] = [];
  for await (const item of client(mock.fetch).assets.listAll({ kind: "video" })) ids.push(item.id);
  assert.deepEqual(ids, ["ast_1", "ast_2"]);
  assert.equal(mock.calls.length, 1);
});

void test("get, update and delete address one asset by id or by its sparkray://a/ reference", async () => {
  const mock = scripted([
    envelope(asset()),
    envelope(asset("ast_hero", { name: "Hero v2" })),
    envelope({ id: "ast_hero", deleted: true }),
  ]);
  const assets = client(mock.fetch).assets;

  await assets.get("ast_hero");
  const renamed = await assets.update("sparkray://a/ast_hero", { name: "Hero v2" });
  const deleted = await assets.delete("  ast_hero  ");

  assert.equal(renamed.name, "Hero v2");
  assert.deepEqual(deleted, { id: "ast_hero", deleted: true });
  assert.deepEqual(
    mock.calls.map((call) => `${call.method} ${call.url}`),
    [`GET ${API}/assets/ast_hero`, `PATCH ${API}/assets/ast_hero`, `DELETE ${API}/assets/ast_hero`],
  );
  assert.deepEqual(mock.calls[1]?.body, { name: "Hero v2" });
  // Rename and delete are safe to repeat, so they carry no Idempotency-Key.
  assert.equal(mock.calls[1]?.headers.has("idempotency-key"), false);
  assert.equal(mock.calls[2]?.headers.has("idempotency-key"), false);
});

void test("update sends only the fields given, so a favorite toggle leaves the name alone", async () => {
  const mock = scripted([
    envelope(asset("ast_hero", { favorite: true })),
    envelope(asset("ast_hero", { favorite: false, name: "Hero v3", tags: ["cover"] })),
  ]);
  const assets = client(mock.fetch).assets;

  const starred = await assets.update("sparkray://a/ast_hero", { favorite: true });
  await assets.update("ast_hero", { name: "Hero v3", favorite: false, tags: ["cover"] });

  assert.equal(starred.favorite, true);
  assert.deepEqual(mock.calls[0]?.body, { favorite: true });
  assert.deepEqual(mock.calls[1]?.body, { name: "Hero v3", favorite: false, tags: ["cover"] });

  await assert.rejects(assets.update("ast_hero", {}), /needs a name, a favorite flag, tags, or a mix/);
  assert.equal(mock.calls.length, 2);
});

void test("an unknown asset is a 404 and a removed file is a 410, neither retried", async () => {
  const mock = scripted([
    failure(404, { msg: "asset not found" }),
    failure(410, { msg: "asset unavailable", data: { reason: "ASSET_UNAVAILABLE" } }),
  ]);
  const assets = client(mock.fetch, 2).assets;
  await assert.rejects(assets.delete("ast_gone"), SparkRayNotFoundError);
  await assert.rejects(assets.get("ast_gone"), (error: unknown) => {
    assert.ok(error instanceof SparkRayGoneError);
    assert.equal(error.reason, "ASSET_UNAVAILABLE");
    return true;
  });
  assert.equal(mock.calls.length, 2);
});

void test("asset ids are path-encoded and an empty reference is refused locally", async () => {
  const mock = scripted([envelope(asset())]);
  const assets = client(mock.fetch).assets;

  await assets.get("ast_a/../b");
  assert.equal(mock.calls[0]?.url, `${API}/assets/ast_a%2F..%2Fb`);

  await assert.rejects(assets.get("sparkray://a/"), /assetId is required/);
  await assert.rejects(assets.delete(" "), /assetId is required/);
  assert.equal(mock.calls.length, 1);
});

void test("a failure's data.reason becomes SparkRayApiError.reason, unknown values included", async () => {
  const mock = scripted([
    failure(409, { data: { reason: "LIBRARY_FULL" } }),
    failure(400, { data: { reason: "REASON_FROM_THE_FUTURE" } }),
    failure(400),
    failure(400, { data: { reason: 42 } }),
  ]);
  const assets = client(mock.fetch).assets;
  const reasons: unknown[] = [];
  for (let index = 0; index < 4; index += 1) {
    await assert.rejects(assets.create({ source: "upload", fileId: "fil_1" }), (error: unknown) => {
      assert.ok(error instanceof SparkRayApiError);
      assert.equal(error.requestId, "req_fail");
      reasons.push(error.reason);
      return true;
    });
  }

  assert.deepEqual(reasons, ["LIBRARY_FULL", "REASON_FROM_THE_FUTURE", undefined, undefined]);
});

void test("a 403 for a key without the asset permission names it and is never retried", async () => {
  const mock = scripted([failure(403)]);

  await assert.rejects(client(mock.fetch, 2).assets.list(), (error: unknown) => {
    assert.ok(error instanceof SparkRayPermissionError);
    assert.equal(error.status, 403);
    assert.equal(error.code, 403);
    assert.equal(error.kind, "missing_capability");
    assert.equal(error.capability, "read_assets");
    return true;
  });
  assert.equal(mock.calls.length, 1, "a 403 is a decision, not a transient failure");
});

void test("uploadFile uploads, commits and saves under the file name", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-assets-"));
  const filePath = join(directory, "hero portrait.png");
  await writeFile(filePath, Uint8Array.from([137, 80, 78, 71]));
  const mock = scripted([
    envelope({
      fileId: "fil_9",
      key: "pending",
      uploadUrl: "https://storage.example/upload/fil_9",
      method: "PUT",
      headers: { "Content-Type": "image/png" },
      expiresAt: "2026-10-12T00:10:00Z",
      maxBytes: 10_485_760,
    }),
    (call) => {
      assert.equal(call.headers.has("authorization"), false);
      return new Response(null, { status: 204 });
    },
    envelope({
      fileId: "fil_9",
      status: "ready",
      bytes: 4,
      contentType: "image/png",
      sha256: "a".repeat(64),
      uri: "sparkray://f/fil_9",
      expiresAt: "2026-10-13T00:00:00Z",
    }),
    envelope(asset("ast_up", { source: "upload", name: "hero portrait.png" })),
  ]);
  try {
    const saved = await client(mock.fetch).assets.uploadFile(filePath);

    assert.equal(saved.id, "ast_up");
    const save = mock.calls[3];
    assert.equal(save?.url, `${API}/assets`);
    assert.deepEqual(save?.body, {
      source: "upload",
      fileId: "fil_9",
      name: "hero portrait.png",
    });
    assert.match(save?.headers.get("idempotency-key") ?? "", UUID);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("uploadFile takes an explicit name and does not save when the upload fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sparkray-assets-"));
  const filePath = join(directory, "clip.mp4");
  await writeFile(filePath, Uint8Array.from([0, 0, 0, 24]));
  const ticket = envelope({
    fileId: "fil_5",
    key: "pending",
    uploadUrl: "https://storage.example/upload/fil_5",
    method: "PUT",
    headers: {},
    expiresAt: "2026-10-12T00:10:00Z",
    maxBytes: 94_371_840,
  });
  const committed = envelope({
    fileId: "fil_5",
    status: "ready",
    bytes: 4,
    contentType: "video/mp4",
    sha256: "b".repeat(64),
    uri: "sparkray://f/fil_5",
    expiresAt: "2026-10-13T00:00:00Z",
  });
  const named = scripted([
    ticket,
    new Response(null, { status: 204 }),
    committed,
    envelope(asset("ast_clip", { kind: "video", source: "upload", name: "Opening shot" })),
  ]);
  const failing = scripted([
    envelope({
      fileId: "fil_6",
      key: "pending",
      uploadUrl: "https://storage.example/upload/fil_6",
      method: "PUT",
      headers: {},
      expiresAt: "2026-10-12T00:10:00Z",
      maxBytes: 94_371_840,
    }),
    new Response("denied", { status: 403 }),
  ]);
  try {
    await client(named.fetch).assets.uploadFile(filePath, { name: "Opening shot" });
    assert.deepEqual(named.calls[3]?.body, {
      source: "upload",
      fileId: "fil_5",
      name: "Opening shot",
    });

    await assert.rejects(client(failing.fetch).assets.uploadFile(filePath), /presigned upload/);
    assert.equal(failing.calls.length, 2, "nothing is saved when the bytes never arrived");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
void test("library usage and entity references use authenticated, encoded reads", async () => {
  const entity = { id: "ent_1", assets: [{ uri: "sparkray://a/ast_hero" }] };
  const api = scripted([envelope({ bytes: 7 }), envelope({ items: [entity], nextCursor: "b" }), envelope(entity)]);
  const sdk = client(api.fetch);
  assert.equal((await sdk.getAssetsUsage()).bytes, 7);
  assert.equal((await sdk.listAssetEntities({ kind: "character", cursor: "a+b", limit: 3 })).nextCursor, "b");
  assert.deepEqual((await sdk.getAssetEntity("a/b")).assets, entity.assets);
  assert.deepEqual(api.calls.map(c => c.url), [
    `${API}/assets/usage`, `${API}/assets/entities?kind=character&cursor=a%2Bb&limit=3`, `${API}/assets/entities/a%2Fb`,
  ]);
  await assert.rejects(sdk.getAssetEntity(" "), /entityId/);
});

void test("prompt enhancement maps taskType and preserves the replay key and cost", async () => {
  const api = scripted([envelope({ prompt: "Sunrise", costUsd: "0.001" })]);
  const result = await client(api.fetch).enhancePrompt(
    { prompt: "Sun", taskType: "text-to-video", approach: "expand", look: "anime" },
    { idempotencyKey: "rewrite-1" },
  );
  assert.equal(result.costUsd, "0.001");
  assert.equal(api.calls[0]?.url, `${API}/prompts/enhance`);
  assert.equal(api.calls[0]?.method, "POST");
  assert.equal(api.calls[0]?.headers.get("Idempotency-Key"), "rewrite-1");
  assert.deepEqual(api.calls[0]?.body, { prompt: "Sun", task: "text-to-video", approach: "expand", look: "anime" });
});
