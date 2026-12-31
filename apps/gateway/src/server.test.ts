import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { afterEach, test, vi } from "vitest";
import { createGatewayServer } from "./gateway.js";

vi.mock("./environment.js", () => ({ loadProjectEnvironment: vi.fn() }));
vi.mock("./gateway.js", () => ({ createGatewayServer: vi.fn() }));
vi.mock("./config.js", () => ({
  loadGatewayRuntimeConfig: () => ({
    host: "localhost", port: 0, logLevel: "info", allowedOrigins: [],
    ttsEnabled: true, realtimeSttEnabled: true, ttsFormat: "wav"
  })
}));

const signals = ["SIGINT", "SIGTERM"] as const;
const originalListeners = new Map(signals.map((signal) => [signal, new Set(process.listeners(signal))]));
const originalExitCode = process.exitCode;

function addedListeners(signal: typeof signals[number]) {
  return process.listeners(signal).filter((listener) => !originalListeners.get(signal)!.has(listener));
}

afterEach(() => {
  for (const signal of signals) {
    for (const listener of addedListeners(signal)) process.off(signal, listener);
  }
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.resetModules();
});

test("startup errors use structured redacted logging and set failure status", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(createGatewayServer).mockImplementationOnce(async () => {
    await setImmediate();
    throw new Error("Bearer private");
  });
  await import("./server.js");
  await vi.waitFor(() => {
    assert.equal(log.mock.calls.length, 1);
    assert.equal(process.exitCode, 1);
  });
  const entry = JSON.parse(log.mock.calls[0][0]);
  assert.equal(entry.event, "gateway.start_failed");
  assert.equal(entry.error, "[redacted]");
});

test("entry point wires optional providers and handles shutdown rejection only once", async () => {
  const close = vi.fn(async () => {
    await setImmediate();
    throw new Error("close failed");
  });
  vi.mocked(createGatewayServer, { partial: true }).mockImplementationOnce(async () => {
    await setImmediate();
    return { port: 8787, close };
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await import("./server.js");
  await vi.waitFor(() => {
    for (const signal of signals) assert.equal(addedListeners(signal).length, 1);
  });
  for (const signal of signals) addedListeners(signal)[0](signal);
  await vi.waitFor(() => {
    assert.equal(log.mock.calls.length, 1);
    assert.equal(process.exitCode, 1);
  });

  const options = vi.mocked(createGatewayServer).mock.calls.at(-1)![0];
  assert.ok(options.providers.tts);
  assert.ok(options.providers.streamingStt);
  assert.equal(options.ttsFormat, "wav");
  assert.equal(close.mock.calls.length, 1);
  assert.equal(JSON.parse(log.mock.calls[0][0]).event, "gateway.stop_failed");
});
