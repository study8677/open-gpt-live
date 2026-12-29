import { describe, expect, it } from "vitest";
import {
  beginLatencyRequest,
  markLatency,
  settleLatencyRequest,
  type LatencyRegistry
} from "./latency-metrics";

describe("latency metrics", () => {
  it("calculates voice milestones from one browser monotonic clock", () => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "voice-1", "live", 100);
    markLatency(registry, "voice-1", "speechStartedAt", 100);
    markLatency(registry, "voice-1", "firstPartialAt", 420);
    markLatency(registry, "voice-1", "speechEndedAt", 1_000);
    markLatency(registry, "voice-1", "finalTranscriptAt", 1_610);
    markLatency(registry, "voice-1", "firstLlmDeltaAt", 2_090);
    const result = markLatency(
      registry,
      "voice-1",
      "firstAudioPlaybackAt",
      2_810
    );

    expect(result).toMatchObject({
      sttFirstPartialMs: 320,
      sttFinalMs: 610,
      llmFirstDeltaMs: 480,
      ttsFirstAudioMs: 720,
      speechEndToFirstAudioMs: 1_810
    });
  });

  it("keeps completed milestones after interruption and ignores duplicates", () => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "voice-1", "ptt", 10);
    markLatency(registry, "voice-1", "speechStartedAt", 10);
    markLatency(registry, "voice-1", "firstPartialAt", 30);
    markLatency(registry, "voice-1", "firstPartialAt", 90);

    expect(settleLatencyRequest(registry, "voice-1", "interrupted")).toMatchObject({
      status: "interrupted",
      sttFirstPartialMs: 20
    });
  });

  it.each(["interrupted", "error"] as const)(
    "ignores late playback after a request settles as %s",
    (status) => {
      const registry: LatencyRegistry = new Map();
      beginLatencyRequest(registry, "voice", "live", 0);
      markLatency(registry, "voice", "speechEndedAt", 100);
      markLatency(registry, "voice", "finalTranscriptAt", 100);
      markLatency(registry, "voice", "firstLlmDeltaAt", 225);
      const settled = settleLatencyRequest(registry, "voice", status);

      expect(settled?.sttFinalMs).toBe(0);
      expect(markLatency(registry, "voice", "firstAudioPlaybackAt", 300))
        .toStrictEqual(settled);
      expect(registry.get("voice")?.firstAudioPlaybackAt).toBeUndefined();
    }
  );

  it("allows playback to start after successful generation completes", () => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "voice", "ptt", 0);
    markLatency(registry, "voice", "firstLlmDeltaAt", 225);
    settleLatencyRequest(registry, "voice", "completed");

    expect(markLatency(registry, "voice", "firstAudioPlaybackAt", 300))
      .toMatchObject({ status: "completed", ttsFirstAudioMs: 75 });
  });

  it("uses request start as the LLM baseline for text requests", () => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "text-1", "text", 50);
    const result = markLatency(registry, "text-1", "firstLlmDeltaAt", 175);

    expect(result?.llmFirstDeltaMs).toBe(125);
    expect(result?.sttFinalMs).toBeUndefined();
  });

  it("retains completed values when a provider error settles the request", () => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "voice-error", "live", 0);
    markLatency(registry, "voice-error", "speechEndedAt", 100);
    markLatency(registry, "voice-error", "finalTranscriptAt", 180);

    expect(settleLatencyRequest(registry, "voice-error", "error")).toMatchObject({
      status: "error",
      sttFinalMs: 80
    });
  });

  it.each([
    {
      name: "equal timestamps round to measured 0 ms",
      start: 200,
      end: 200,
      expected: 0
    },
    {
      name: "positive sub-millisecond interval (<0.5 ms) rounds to 0 ms",
      start: 200,
      end: 200.4,
      expected: 0
    },
    {
      name: "ordinary fractional interval rounds up at >=0.5 ms",
      start: 200,
      end: 200.6,
      expected: 1
    },
    {
      name: "backwards end time is unavailable (undefined)",
      start: 200,
      end: 199,
      expected: undefined
    },
    {
      name: "missing end time is unavailable (undefined)",
      start: 200,
      end: undefined,
      expected: undefined
    }
  ])("distinguishes zero vs unavailable latency: $name", ({ start, end, expected }) => {
    const registry: LatencyRegistry = new Map();
    beginLatencyRequest(registry, "boundary-case", "live", 50);
    markLatency(registry, "boundary-case", "speechStartedAt", start);
    if (end !== undefined) {
      markLatency(registry, "boundary-case", "firstPartialAt", end);
    }
    const snapshot = markLatency(registry, "boundary-case", "firstLlmDeltaAt", 350);

    expect(snapshot?.sttFirstPartialMs).toBe(expected);
    // An unavailable or 0 ms STT metric must not erase a valid LLM latency measurement.
    expect(snapshot?.llmFirstDeltaMs).toBe(300);
  });
});
