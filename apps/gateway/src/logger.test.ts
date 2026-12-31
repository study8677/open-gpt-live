import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createJsonLogger, safeMessage } from "./logger.js";

afterEach(() => { vi.restoreAllMocks(); });

test("level filtering, destinations and reserved JSON fields", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const logger = createJsonLogger("warn");
  logger.info("ignored");
  logger.warn("warning", { level: "info", event: "fake", timestamp: 0, count: 2 });
  logger.error("failed", { error: new Error("offline") });
  assert.equal(log.mock.calls.length, 0);
  const entry = JSON.parse(warn.mock.calls[0][0]);
  assert.equal(entry.level, "warn");
  assert.equal(entry.event, "warning");
  assert.equal(entry.count, 2);
  assert.equal(new Date(entry.timestamp).toISOString(), entry.timestamp);
  assert.equal(JSON.parse(error.mock.calls[0][0]).error, "offline");
});

test("nested credentials, private data, binary, cycles and long errors are safe to log", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const fields: Record<string, unknown> = {
    headers: { Authorization: "private", "x-api-key": "private" },
    nested: [{ text: "private", token: "private", secret: "private", content: "private" }],
    error: new Error("Bearer private"), info: "api_key=private", reason: "sk-private",
    audio: "private", transcript: "private", data: Buffer.from("private"), size: 1n,
    raw: new ArrayBuffer(4), shared: new SharedArrayBuffer(4), chunk: "private",
    detail: new Error("x".repeat(1200)), other: "x".repeat(1200)
  };
  fields.self = fields;
  createJsonLogger("info").info("test", fields);
  const line = log.mock.calls[0][0];
  assert.doesNotMatch(line, /private/);
  const entry = JSON.parse(line);
  assert.equal(entry.size, "1");
  assert.equal(entry.detail.length, 1000);
  assert.equal(entry.other.length, 1000);
  assert.equal(entry.self, "[circular]");
  for (const key of ["data", "raw", "shared", "chunk"]) {
    assert.equal(entry[key], "[redacted]");
  }
});

test("only ancestors are circular, including arrays and multiple references to the root", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const shared = { count: 1 };
  const items: unknown[] = [shared];
  const fields = { left: shared, right: shared, items };
  items.push(items, fields, fields);
  createJsonLogger("info").info("test", fields);
  const entry = JSON.parse(log.mock.calls[0][0]);
  assert.deepEqual(entry.left, shared);
  assert.deepEqual(entry.right, shared);
  assert.deepEqual(entry.items, [shared, "[circular]", "[circular]", "[circular]"]);
});

test("Basic credentials and escaped credential keys are redacted without hiding ordinary errors", () => {
  for (const message of [
    "request failed: Basic dXNlcjpwYXNz",
    "basic YTpi",
    "Authorization: Basic short",
    'wrapped: {\\"api_key\\":\\"private\\"}',
    'wrapped: {\\"authorization\\":\\"private\\"}',
    "wrapped: {\\'password\\' = \\'private\\'}"
  ]) assert.equal(safeMessage(message), "[redacted]");
  for (const message of ["Basic validation failed", "Only basic PCM16 is supported"]) {
    assert.equal(safeMessage(message), message);
  }
});
