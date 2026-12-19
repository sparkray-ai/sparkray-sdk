import assert from "node:assert/strict";
import { test } from "node:test";

import YAML from "yaml";

import {
  ERROR_REASONS,
  OUTPUT_LIST_KEYS,
  TERMINAL_TASK_STATES,
  WEBHOOK_EVENTS,
  readOpenApiContract,
  type Asset,
  type Balance,
  type PurgeTaskResult,
  type TaskQuote,
  type TaskRecord,
  type UploadedFile,
  type UploadTicket,
  type UsageReport,
  type WebhookTaskEvent,
  type components,
} from "../src/index.js";

type Schemas = components["schemas"];

/* Compile-time: every contract shape the SDK returns is assignable to the SDK's own type. */
const _taskRecord = (value: Schemas["TaskRecord"]): TaskRecord => value;
const _quote = (value: Schemas["TaskQuoteResponse"]): TaskQuote => value;
const _balance = (value: Schemas["Balance"]): Balance => value;
const _usage = (value: Schemas["APIKeyUsageResponse"]): UsageReport => value;
const _purge = (value: Schemas["TaskPurgeResponse"]): PurgeTaskResult => value;
const _ticket = (value: Schemas["UploadURLResponse"]): UploadTicket => value;
const _file = (value: Schemas["FileCommitResponse"]): UploadedFile => value;
const _asset = (value: Schemas["Asset"]): Asset => value;
const _webhook = (value: Schemas["WebhookTaskEvent"]): WebhookTaskEvent => value;
void [_taskRecord, _quote, _balance, _usage, _purge, _ticket, _file, _asset, _webhook];

interface Contract {
  paths: Record<string, Record<string, { operationId?: string }>>;
  webhooks: Record<string, unknown>;
  components: { schemas: Record<string, Record<string, unknown>> };
}

async function contract(): Promise<Contract> {
  return YAML.parse(await readOpenApiContract()) as Contract;
}

function enumOf(schema: unknown, ...path: string[]): string[] {
  let node: unknown = schema;
  for (const key of path) node = (node as Record<string, unknown> | undefined)?.[key];
  const values = (node as { enum?: string[]; const?: string } | undefined) ?? {};
  return values.enum ?? (values.const === undefined ? [] : [values.const]);
}

void test("the exported reasons match the bundled contract's enum exactly", async () => {
  const { components: c } = await contract();
  const parts = (c.schemas.ErrorEnvelope as { allOf: unknown[] }).allOf;
  const listed = parts.map((part) => enumOf(part, "properties", "data", "properties", "reason")).find((v) => v.length);
  assert.ok(listed, "the contract no longer declares data.reason");
  assert.deepEqual([...ERROR_REASONS].sort(), [...listed].sort());
});

void test("task states, webhook events and output keys match the contract", async () => {
  const { components: c } = await contract();
  const states = enumOf(c.schemas.TaskRecord, "properties", "state");
  assert.deepEqual(["queued", "running", ...TERMINAL_TASK_STATES].sort(), [...states].sort());
  const events = [
    ...enumOf(c.schemas.WebhookTaskEvent, "properties", "event"),
    ...enumOf(c.schemas.WebhookTestEvent, "properties", "event"),
  ];
  assert.deepEqual([...WEBHOOK_EVENTS].sort(), events.sort());
  const outputDescription = String((c.schemas.TaskOutput as { description?: string }).description);
  for (const key of OUTPUT_LIST_KEYS) assert.match(outputDescription, new RegExp(`\`${key}\``), key);
});

void test("the quote schema has no quote ID, locked price or expiry", async () => {
  const { components: c } = await contract();
  const fields = Object.keys((c.schemas.TaskQuoteResponse as { properties: object }).properties);
  for (const stale of ["quoteId", "estimatedCost", "maxCharge", "expiresAt"]) assert.equal(fields.includes(stale), false, stale);
  assert.ok(fields.includes("amountUsd") && fields.includes("maxAmountUsd"));
});

void test("every route the client calls exists in the contract, and the removed ones do not", async () => {
  const { paths } = await contract();
  const used: Array<[string, string]> = [
    ["get", "/v1/models"],
    ["get", "/v1/tasks"],
    ["post", "/v1/tasks"],
    ["get", "/v1/tasks/{taskId}"],
    ["delete", "/v1/tasks/{taskId}/content"],
    ["post", "/api/v1/jobs/quote"],
    ["post", "/api/v1/jobs/retry"],
    ["post", "/api/v1/jobs/stream"],
    ["get", "/api/v1/chat/credit"],
    ["get", "/api/v1/usage"],
    ["get", "/api/v1/models"],
    ["get", "/api/v1/models/{model}"],
    ["post", "/api/v1/common/upload-url"],
    ["post", "/api/v1/files/{fileId}/commit"],
    ["post", "/api/v1/files/import"],
    ["post", "/api/v1/common/download-url"],
    ["get", "/console/v1/catalog/prompt-enhance"],
    ["get", "/api/v1/assets/usage"],
    ["get", "/api/v1/assets/entities"],
    ["get", "/api/v1/assets/entities/{id}"],
    ["post", "/api/v1/prompts/enhance"],
    ["get", "/api/v1/assets"],
    ["post", "/api/v1/assets"],
    ["get", "/api/v1/assets/{assetId}"],
    ["patch", "/api/v1/assets/{assetId}"],
    ["delete", "/api/v1/assets/{assetId}"],
  ];
  for (const [method, path] of used) assert.ok(paths[path]?.[method], `${method.toUpperCase()} ${path}`);
  for (const path of Object.keys(paths)) {
    assert.doesNotMatch(path, /^\/v1beta\/|cancel/i, path);
  }
});

void test("Messages alone allows the Anthropic key header as a Bearer alternative", async () => {
  const api = YAML.parse(await readOpenApiContract());
  assert.deepEqual(api.security, [{ bearerAuth: [] }]);
  assert.deepEqual(api.components.securitySchemes["x-api-key"], { type: "apiKey", in: "header", name: "x-api-key" });
  assert.deepEqual(api.paths["/v1/messages"].post.security, [{ bearerAuth: [] }, { "x-api-key": [] }]);
  assert.equal(api.paths["/api/v1/prompts/enhance"].post.security, undefined);
});
