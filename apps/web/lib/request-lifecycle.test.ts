import { describe, expect, it } from "vitest";
import {
  beginRequest,
  canAcceptRequestEvent,
  cancelActiveRequests,
  settleRequest,
  transitionRequest,
  type RequestLifecycleRegistry
} from "./request-lifecycle";

describe("request lifecycle", () => {
  it("tracks an active voice turn through playback", () => {
    const registry: RequestLifecycleRegistry = new Map();
    beginRequest(registry, "voice-1", "recording", 1);

    expect(transitionRequest(registry, "voice-1", "transcribing", 2)).toBe(true);
    expect(transitionRequest(registry, "voice-1", "responding", 3)).toBe(true);
    expect(transitionRequest(registry, "voice-1", "playing", 4)).toBe(true);
    expect(canAcceptRequestEvent(registry, "voice-1", ["playing"])).toBe(true);
  });

  it("rejects late events after cancellation", () => {
    const registry: RequestLifecycleRegistry = new Map();
    beginRequest(registry, "voice-1", "recording", 1);
    settleRequest(registry, "voice-1", "cancelled", 2);

    expect(canAcceptRequestEvent(registry, "voice-1")).toBe(false);
    expect(transitionRequest(registry, "voice-1", "playing", 3)).toBe(false);
  });

  it("cancels only non-terminal requests after a disconnect", () => {
    const registry: RequestLifecycleRegistry = new Map();
    beginRequest(registry, "active", "responding", 1);
    beginRequest(registry, "done", "responding", 1);
    settleRequest(registry, "done", "completed", 2);

    expect(cancelActiveRequests(registry, 3)).toEqual(["active"]);
    expect(canAcceptRequestEvent(registry, "active")).toBe(false);
  });

  it("keeps finished entries at 200 and prunes the oldest completed entry on insertion 201", () => {
    const registry: RequestLifecycleRegistry = new Map();
    beginRequest(registry, "completed-0", "recording", 0);
    settleRequest(registry, "completed-0", "completed", 1);

    for (let i = 1; i < 200; i += 1) {
      beginRequest(registry, `active-${i}`, "recording", i);
    }

    expect(registry.size).toBe(200);
    expect(registry.has("completed-0")).toBe(true);

    beginRequest(registry, "active-200", "recording", 200);
    expect(registry.size).toBe(200);
    expect(registry.has("completed-0")).toBe(false);
    expect(canAcceptRequestEvent(registry, "active-1")).toBe(true);
    expect(transitionRequest(registry, "active-1", "transcribing", 201)).toBe(true);
  });

  it("prunes a cancelled entry on insertion 201 while keeping active requests", () => {
    const registry: RequestLifecycleRegistry = new Map();
    beginRequest(registry, "active-0", "recording", 0);
    beginRequest(registry, "cancelled-1", "recording", 1);
    settleRequest(registry, "cancelled-1", "cancelled", 2);

    for (let i = 2; i < 200; i += 1) {
      beginRequest(registry, `active-${i}`, "recording", i);
    }

    expect(registry.size).toBe(200);
    expect(registry.has("cancelled-1")).toBe(true);

    beginRequest(registry, "active-200", "recording", 200);
    expect(registry.size).toBe(200);
    expect(registry.has("cancelled-1")).toBe(false);
    expect(canAcceptRequestEvent(registry, "active-0")).toBe(true);
    expect(transitionRequest(registry, "active-0", "responding", 201)).toBe(true);
  });

  it("does not evict active entries at 201 until a request settles", () => {
    const registry: RequestLifecycleRegistry = new Map();
    for (let i = 0; i < 201; i += 1) {
      beginRequest(registry, `active-${i}`, "recording", i);
    }

    expect(registry.size).toBe(201);
    expect(canAcceptRequestEvent(registry, "active-0")).toBe(true);

    settleRequest(registry, "active-0", "completed", 300);
    expect(registry.size).toBe(200);
    expect(registry.has("active-0")).toBe(false);
    expect(canAcceptRequestEvent(registry, "active-1")).toBe(true);
    expect(transitionRequest(registry, "active-1", "playing", 301)).toBe(true);
  });
});
