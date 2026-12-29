import { describe, expect, it } from "vitest";
import { appendPreRollFrame, LIVE_PCM_FRAME_MS, LIVE_PCM_SAMPLE_RATE, Pcm16FrameBuffer, StreamingPcm16Resampler } from "./audio-pcm";
import { DEFAULT_VAD_CONFIG, resolveVadConfig, type VadConfig } from "./live-config";
import {
  AdaptiveVadEngine,
  type SpeechDetectorEvent,
  type SpeechDetectorResult
} from "./vad-engine";

const testConfig: VadConfig = {
  ...DEFAULT_VAD_CONFIG,
  calibrationMs: 200,
  startDebounceMs: 150,
  minimumSpeechMs: 300,
  hangoverMs: 500,
  maxTurnMs: 2_000,
  noiseFloorSmoothing: 0.2
};

function createHarness(overrides: Partial<VadConfig> = {}) {
  const engine = new AdaptiveVadEngine({ ...testConfig, ...overrides });
  let now = 0;
  engine.reset(now);

  const frame = (
    rms: number,
    options: {
      advanceMs?: number;
      durationMs?: number;
      playbackActive?: boolean;
      suppressStartsUntil?: number;
    } = {}
  ): SpeechDetectorResult => {
    now += options.advanceMs ?? 50;
    return engine.processFrame({
      rms,
      now,
      durationMs: options.durationMs,
      playbackActive: options.playbackActive ?? false,
      suppressStartsUntil: options.suppressStartsUntil ?? 0
    });
  };

  const repeat = (
    rms: number,
    count: number,
    options: Parameters<typeof frame>[1] = {}
  ): SpeechDetectorEvent[] => {
    const events: SpeechDetectorEvent[] = [];
    for (let index = 0; index < count; index += 1) {
      const result = frame(rms, options);
      if (result.event) events.push(result.event);
    }
    return events;
  };

  return { engine, frame, repeat, get now() { return now; } };
}

function calibrate(harness: ReturnType<typeof createHarness>, rms = 0.004) {
  harness.repeat(rms, 5);
  expect(harness.engine.getSnapshot().state).toBe("idle");
}

describe("AdaptiveVadEngine", () => {
  it("calibrates against continuous ambient noise without opening a turn", () => {
    const harness = createHarness();
    const events = harness.repeat(0.006, 20);

    expect(events).toEqual([]);
    expect(harness.engine.getSnapshot()).toMatchObject({
      state: "idle",
      adaptive: true
    });
    expect(harness.engine.getSnapshot().noiseFloor).toBeCloseTo(0.006, 3);
    expect(harness.engine.getSnapshot().speechThreshold).toBeGreaterThan(0.006);
  });

  it("waits for usable input before calibrating even after a long startup delay", () => {
    const harness = createHarness();
    expect(harness.repeat(0, 100)).toEqual([]);
    expect(harness.frame(Number.NaN).snapshot).toMatchObject({
      state: "calibrating",
      calibrationProgress: 0
    });
    expect(harness.frame(0.0002, { advanceMs: 2_000 }).snapshot).toMatchObject({
      state: "calibrating",
      calibrationProgress: 0
    });
    harness.repeat(0.0002, 4);
    expect(harness.engine.getSnapshot().state).toBe("idle");
  });

  it("does not treat a single spike followed by a muted source as ready", () => {
    const harness = createHarness();
    harness.frame(0.02);
    harness.repeat(0, 80);
    expect(harness.engine.getSnapshot()).toMatchObject({
      state: "calibrating",
      calibrationProgress: 0
    });
  });

  it("rejects a one-frame noise spike during idle", () => {
    const harness = createHarness();
    calibrate(harness);

    expect(harness.frame(0.08).snapshot.state).toBe("speech_candidate");
    const quiet = harness.frame(0.004);
    expect(quiet.event).toBeUndefined();
    expect(quiet.snapshot.state).toBe("idle");
  });

  it("keeps one turn across a short pause and ends after the grace window", () => {
    const harness = createHarness();
    calibrate(harness);

    const starts = harness.repeat(0.05, 5);
    expect(starts).toEqual([
      expect.objectContaining({ type: "speech_start" })
    ]);
    expect(harness.engine.isTurnActive()).toBe(true);

    expect(harness.repeat(0.001, 6)).toEqual([]);
    expect(harness.engine.getSnapshot().state).toBe("pause");
    expect(harness.repeat(0.05, 4)).toEqual([]);
    expect(harness.engine.getSnapshot().state).toBe("speaking");

    const endings = harness.repeat(0.001, 12);
    expect(endings).toEqual([
      expect.objectContaining({ type: "speech_end", reason: "silence" })
    ]);
    expect(harness.engine.getSnapshot().state).toBe("idle");
  });

  it("cancels a turn that never reaches the minimum voiced duration", () => {
    const harness = createHarness({
      startDebounceMs: 100,
      minimumSpeechMs: 450,
      hangoverMs: 300
    });
    calibrate(harness);

    expect(harness.repeat(0.05, 4)).toEqual([
      expect.objectContaining({ type: "speech_start" })
    ]);
    expect(harness.repeat(0.001, 8)).toEqual([
      expect.objectContaining({ type: "speech_cancel", reason: "too_short" })
    ]);
  });

  describe("candidate continuity across missing frames", () => {
    const fixedDefaults = { ...DEFAULT_VAD_CONFIG, adaptiveEnabled: false };

    it.each([20, 600])("does not confirm two isolated voiced frames separated by %i ms", (gapMs) => {
      const harness = createHarness(fixedDefaults);
      expect(harness.frame(0.2, { advanceMs: 0 }).event).toBeUndefined();
      expect(harness.frame(0.2, { advanceMs: gapMs }).event).toBeUndefined();
      expect(harness.repeat(0, 40, { advanceMs: 20 })).toEqual([]);
      expect(harness.engine.getSnapshot().state).toBe("idle");
    });

    it("restarts the candidate clock at the first observed voice after a gap", () => {
      const harness = createHarness(fixedDefaults);
      harness.frame(0.2, { advanceMs: 0 });
      expect(harness.frame(0.2, { advanceMs: 600 }).snapshot.state).toBe("speech_candidate");
      expect(harness.repeat(0.2, 7, { advanceMs: 20 })).toEqual([]);
      expect(harness.frame(0.2, { advanceMs: 20 }).event).toEqual({
        type: "speech_start", startedAt: 600
      });
      // Additional observed speech satisfies minimum voiced duration.
      expect(harness.repeat(0.2, 3, { advanceMs: 20 })).toEqual([]);
      expect(harness.repeat(0, 40, { advanceMs: 20 })).toEqual([
        expect.objectContaining({ type: "speech_end", reason: "silence" })
      ]);
    });

    it("does not credit the missing interval toward minimum voiced duration", () => {
      const harness = createHarness(fixedDefaults);
      harness.frame(0.2, { advanceMs: 0 });
      harness.frame(0.2, { advanceMs: 600 });
      expect(harness.repeat(0.2, 8, { advanceMs: 20 })).toEqual([
        { type: "speech_start", startedAt: 600 }
      ]);
      expect(harness.repeat(0, 40, { advanceMs: 20 })).toEqual([
        expect.objectContaining({ type: "speech_cancel", reason: "too_short" })
      ]);
    });

    it("honors suppression before starting a candidate after a gap", () => {
      const harness = createHarness(fixedDefaults);
      harness.frame(0.2, { advanceMs: 0 });
      const suppressed = harness.frame(0.2, { advanceMs: 600, suppressStartsUntil: 700 });
      expect(suppressed.snapshot.state).toBe("idle");
      expect(suppressed.event).toBeUndefined();
      expect(harness.frame(0.2, { advanceMs: 100 }).event).toBeUndefined();
      expect(harness.repeat(0.2, 8, { advanceMs: 20 })).toEqual([
        { type: "speech_start", startedAt: 700 }
      ]);
    });

    it("preserves the existing observed-frame boundary and restarts only above it", () => {
      const atCap = createHarness({ ...fixedDefaults, startDebounceMs: 250 });
      atCap.frame(0.2, { advanceMs: 0 });
      expect(atCap.frame(0.2, { advanceMs: 250 }).event).toEqual({
        type: "speech_start", startedAt: 0
      });
      const overCap = createHarness({ ...fixedDefaults, startDebounceMs: 250 });
      overCap.frame(0.2, { advanceMs: 0 });
      expect(overCap.frame(0.2, { advanceMs: 251 }).event).toBeUndefined();
      expect(overCap.frame(0.2, { advanceMs: 250 }).event).toEqual({
        type: "speech_start", startedAt: 251
      });
    });

    it("keeps the timeout tied to a confirmed turn's start even after another gap", () => {
      const harness = createHarness({ ...fixedDefaults, maxTurnMs: 1000 });
      harness.frame(0.2, { advanceMs: 0 });
      expect(harness.frame(0.2, { advanceMs: 600 }).event).toBeUndefined();
      expect(harness.repeat(0.2, 8, { advanceMs: 20 })).toEqual([
        { type: "speech_start", startedAt: 600 }
      ]);
      expect(harness.frame(0.2, { advanceMs: 839 }).event).toBeUndefined();
      expect(harness.frame(0.2, { advanceMs: 1 }).event).toEqual({
        type: "speech_end", endedAt: 1600, reason: "max_duration"
      });
    });
  });

  it("uses playback boost and post-playback suppression for new starts", () => {
    const harness = createHarness();
    calibrate(harness);

    const playback = harness.frame(0.02, { playbackActive: true });
    expect(playback.snapshot.state).toBe("idle");
    expect(playback.snapshot.speechThreshold).toBeGreaterThan(0.02);

    const suppressedUntil = harness.now + 300;
    harness.repeat(0.05, 5, { suppressStartsUntil: suppressedUntil });
    expect(harness.engine.getSnapshot().state).toBe("idle");

    const starts = harness.repeat(0.05, 5);
    expect(starts).toEqual([
      expect.objectContaining({ type: "speech_start" })
    ]);

    const bargeIn = createHarness();
    calibrate(bargeIn);
    expect(bargeIn.repeat(0.05, 5, { playbackActive: true })).toEqual([
      expect.objectContaining({ type: "speech_start" })
    ]);
  });

  it("discards pending debounce time when suppression begins midway through a speech candidate", () => {
    const harness = createHarness();
    calibrate(harness);

    const candidate = harness.frame(0.05, { advanceMs: 50 });
    expect(harness.now).toBe(300);
    expect(candidate.event).toBeUndefined();
    expect(candidate.snapshot.state).toBe("speech_candidate");

    const suppressedStart = harness.frame(0.05, {
      advanceMs: 100,
      suppressStartsUntil: 600
    });
    expect(harness.now).toBe(400);
    expect(suppressedStart.event).toBeUndefined();
    expect(suppressedStart.snapshot.state).toBe("idle");

    const stillSuppressed = harness.frame(0.05, {
      advanceMs: 199,
      suppressStartsUntil: 600
    });
    expect(harness.now).toBe(599);
    expect(stillSuppressed.event).toBeUndefined();
    expect(stillSuppressed.snapshot.state).toBe("idle");

    const freshCandidate = harness.frame(0.05, {
      advanceMs: 1,
      suppressStartsUntil: 600
    });
    expect(harness.now).toBe(600);
    expect(freshCandidate.event).toBeUndefined();
    expect(freshCandidate.snapshot.state).toBe("speech_candidate");

    const beforeDebounce = harness.frame(0.05, {
      advanceMs: 149,
      suppressStartsUntil: 600
    });
    expect(harness.now).toBe(749);
    expect(beforeDebounce.event).toBeUndefined();
    expect(beforeDebounce.snapshot.state).toBe("speech_candidate");

    const started = harness.frame(0.05, {
      advanceMs: 1,
      suppressStartsUntil: 600
    });
    expect(harness.now).toBe(750);
    expect(started.event).toEqual({
      type: "speech_start",
      startedAt: 600
    });
    expect(started.snapshot.state).toBe("speaking");
  });

  it("recovers from a gradual device noise change without polluting the baseline during speech", () => {
    const harness = createHarness();
    calibrate(harness, 0.003);
    const initialFloor = harness.engine.getSnapshot().noiseFloor;

    for (const level of [0.004, 0.005, 0.006, 0.007, 0.008, 0.009]) {
      expect(harness.repeat(level, 8)).toEqual([]);
    }
    const settledFloor = harness.engine.getSnapshot().noiseFloor;
    expect(settledFloor).toBeGreaterThan(initialFloor);
    expect(harness.engine.getSnapshot().state).toBe("idle");

    harness.repeat(0.08, 5);
    expect(harness.engine.isTurnActive()).toBe(true);
    expect(harness.engine.getSnapshot().noiseFloor).toBeCloseTo(settledFloor, 8);
  });

  it("enforces the maximum turn duration", () => {
    const harness = createHarness({ maxTurnMs: 1_000 });
    calibrate(harness);

    const events = harness.repeat(0.05, 30);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "speech_end", reason: "max_duration" })
    );
  });

  it("cancels short sounds whether hangover or maximum duration ends the turn", () => {
    for (const [hangoverMs, endedAt] of [[800, 1_000], [820, 1_020], [840, 1_020]]) {
      const harness = createHarness({
        adaptiveEnabled: false,
        startDebounceMs: 160,
        minimumSpeechMs: 200,
        maxTurnMs: 1_000,
        hangoverMs
      });
      const options = { advanceMs: 20 };
      // The first voiced frame starts a candidate; eight more contribute 160 ms.
      expect(harness.repeat(0.05, 9, options)).toEqual([
        { type: "speech_start", startedAt: 20 }
      ]);
      expect(harness.repeat(0, 42, options)).toEqual([
        { type: "speech_cancel", endedAt, reason: "too_short" }
      ]);
      expect(harness.engine.getSnapshot().state).toBe("idle");
      expect(harness.repeat(0, 10, options)).toEqual([]);
    }
  });

  it("still completes sufficient speech when maximum duration wins", () => {
    const harness = createHarness({
      adaptiveEnabled: false,
      startDebounceMs: 160,
      minimumSpeechMs: 200,
      maxTurnMs: 1_000,
      hangoverMs: 840
    });
    const options = { advanceMs: 20 };
    expect(harness.repeat(0.05, 11, options)).toEqual([
      { type: "speech_start", startedAt: 20 }
    ]);
    expect(harness.repeat(0, 40, options)).toEqual([
      { type: "speech_end", endedAt: 1_020, reason: "max_duration" }
    ]);
    expect(harness.engine.getSnapshot().state).toBe("idle");
  });

  it("counts final PCM audio independently of callback delay at timeout", () => {
    for (const advanceMs of [50, 150]) {
      const harness = createHarness({
        adaptiveEnabled: false,
        maxTurnMs: 1_000,
        hangoverMs: 1_000
      });
      expect(harness.repeat(0.05, 4, { durationMs: 50 })).toEqual([
        { type: "speech_start", startedAt: 50 }
      ]);
      // Keep the deadline at 1,050 ms with 150 ms of voice already counted.
      expect(harness.frame(0, { advanceMs: 850 - advanceMs, durationMs: 50 }).event).toBeUndefined();
      expect(harness.frame(0.05, { advanceMs, durationMs: 50 }).event).toEqual({
        type: "speech_cancel", endedAt: 1_050, reason: "too_short"
      });
    }
  });

  it("counts voiced time in the final frame only up to the maximum-duration boundary", () => {
    const options = { advanceMs: 20 };
    for (const [spokenFrames, silenceFrames, expected] of [
      [10, 40, { type: "speech_end", reason: "max_duration" }],
      [9, 41, { type: "speech_cancel", reason: "too_short" }]
    ] as const) {
      const harness = createHarness({
        adaptiveEnabled: false,
        startDebounceMs: 160,
        minimumSpeechMs: 200,
        maxTurnMs: 1_000,
        hangoverMs: 1_000
      });
      expect(harness.repeat(0.05, spokenFrames, options)).toEqual([
        { type: "speech_start", startedAt: 20 }
      ]);
      expect(harness.repeat(0, silenceFrames, options)).toEqual([]);
      // 20 ms remain before the deadline, even though this frame arrives 40 ms later.
      expect(harness.frame(0.05, { advanceMs: 40 }).event).toEqual({
        ...expected, endedAt: 1_040
      });
      expect(harness.engine.getSnapshot().state).toBe("idle");
    }
  });

  it("falls back to the fixed thresholds when adaptive mode is disabled", () => {
    const harness = createHarness({ adaptiveEnabled: false });
    const snapshot = harness.engine.getSnapshot();

    expect(snapshot.state).toBe("idle");
    expect(snapshot.speechThreshold).toBe(testConfig.speechThreshold);
    expect(snapshot.silenceThreshold).toBe(testConfig.silenceThreshold);
  });

  it("cancels explicitly from speaking and pause without losing calibration or leaking a delayed end", () => {
    for (const enterState of ["speaking", "pause"] as const) {
      const harness = createHarness();
      calibrate(harness, 0.007);
      const calibratedFloor = harness.engine.getSnapshot().noiseFloor;

      const starts = harness.repeat(0.05, 5);
      expect(starts).toEqual([
        expect.objectContaining({ type: "speech_start" })
      ]);
      if (enterState === "pause") {
        expect(harness.repeat(0.001, 2)).toEqual([]);
      }
      expect(harness.engine.getSnapshot().state).toBe(enterState);

      const cancelled = harness.engine.cancelTurn(harness.now);
      expect(cancelled.state).toBe("idle");
      expect(harness.engine.isTurnActive()).toBe(false);
      expect(cancelled.noiseFloor).toBeCloseTo(calibratedFloor, 8);

      // Quiet frames well past hangoverMs must not emit a delayed speech_end or speech_cancel.
      expect(harness.repeat(0.001, 15)).toEqual([]);
      expect(harness.engine.getSnapshot().state).toBe("idle");

      // A fresh speech sequence starts exactly once after its own debounce interval.
      expect(harness.repeat(0.05, 3)).toEqual([]);
      const nextStarts = harness.repeat(0.05, 2);
      expect(nextStarts).toEqual([
        expect.objectContaining({ type: "speech_start" })
      ]);
      expect(harness.engine.getSnapshot().state).toBe("speaking");
    }
  });

  it("normalizes start debounce reaching or exceeding max turn duration while preserving defaults and cancellation", () => {
    const runContinuousSpeech = (
      overrides: Partial<VadConfig>,
      frameCount: number
    ) => {
      const engine = new AdaptiveVadEngine({
        ...DEFAULT_VAD_CONFIG,
        adaptiveEnabled: false,
        ...overrides
      });
      engine.reset(0);
      const events: Array<{ event: SpeechDetectorEvent; at: number }> = [];
      for (let index = 1; index <= frameCount; index += 1) {
        const at = index * 20;
        const result = engine.processFrame({
          rms: 0.1,
          now: at,
          playbackActive: false,
          suppressStartsUntil: 0
        });
        if (result.event) {
          events.push({ event: result.event, at });
        }
      }
      return { engine, events };
    };

    // Greater-than and equality boundaries both fall back to the default 160 ms debounce.
    for (const startDebounceMs of [2_000, 1_000]) {
      const { events } = runContinuousSpeech(
        { startDebounceMs, maxTurnMs: 1_000 },
        60
      );
      expect(events).toEqual([
        { event: { type: "speech_start", startedAt: 20 }, at: 180 },
        {
          event: { type: "speech_end", endedAt: 1_020, reason: "max_duration" },
          at: 1_020
        },
        // Continuous speech after max_duration starts a new turn after the same 160 ms debounce.
        { event: { type: "speech_start", startedAt: 1_040 }, at: 1_200 }
      ]);
    }

    // Ordinary defaults start after 160 ms and keep speaking past 1 s.
    const defaults = runContinuousSpeech({}, 60);
    expect(defaults.events).toEqual([
      { event: { type: "speech_start", startedAt: 20 }, at: 180 }
    ]);
    expect(defaults.engine.isTurnActive()).toBe(true);

    // Explicit cancellation after a normalized start still resets cleanly.
    const cancelled = runContinuousSpeech(
      { startDebounceMs: 2_000, maxTurnMs: 1_000 },
      12
    );
    expect(cancelled.events).toEqual([
      { event: { type: "speech_start", startedAt: 20 }, at: 180 }
    ]);
    expect(cancelled.engine.cancelTurn(240).state).toBe("idle");
    expect(cancelled.engine.isTurnActive()).toBe(false);
    expect(
      cancelled.engine.processFrame({
        rms: 0.001,
        now: 1_500,
        playbackActive: false,
        suppressStartsUntil: 0
      }).event
    ).toBeUndefined();
  });
});

describe("speech-start pre-roll", () => {
  it.each([
    { debounce: 350, preRoll: 400, hangover: 750, firstFrame: 0, confirmedAt: 350 },
    { debounce: 400, preRoll: 400, hangover: 750, firstFrame: 0, confirmedAt: 400 },
    { debounce: 425, preRoll: 400, hangover: 750, firstFrame: 0, confirmedAt: 450 },
    { debounce: 600, preRoll: 400, hangover: 750, firstFrame: 0, confirmedAt: 600 },
    { debounce: 600, preRoll: 400, hangover: 450, firstFrame: 0, confirmedAt: 400 },
    { debounce: 160, preRoll: 1, hangover: 750, firstFrame: 0, confirmedAt: 200 },
    { debounce: 600, preRoll: 0, hangover: 750, firstFrame: undefined, confirmedAt: 600 }
  ])("preserves the candidate audio for %o", ({
    debounce, preRoll, hangover, firstFrame, confirmedAt
  }) => {
    const config = resolveVadConfig({
      adaptiveEnabled: "0",
      startDebounceMs: String(debounce),
      preRollMs: String(preRoll),
      hangoverMs: String(hangover)
    });
    const engine = new AdaptiveVadEngine(config);
    const frames: { durationMs: number; at: number }[] = [];
    engine.reset(0);
    for (let at = 0; at <= 650; at += LIVE_PCM_FRAME_MS) {
      appendPreRollFrame(frames, { durationMs: LIVE_PCM_FRAME_MS, at }, config.preRollMs);
      const { event } = engine.processFrame({
        rms: 0.2, now: at, playbackActive: false, suppressStartsUntil: 0
      });
      if (event?.type === "speech_start") {
        expect(event.startedAt).toBe(0);
        expect(at).toBe(confirmedAt);
        expect(frames[0]?.at).toBe(firstFrame);
        if (firstFrame !== undefined) {
          expect(frames.at(-1)?.at).toBe(at);
        }
        return;
      }
    }
    expect.fail("expected speech start");
  });
});


describe("PCM-timed speech onset", () => {
  it("retains the candidate despite jitter in independently supplied callback times", () => {
    const config = resolveVadConfig({ adaptiveEnabled: "0", startDebounceMs: "400", preRollMs: "400" });
    const engine = new AdaptiveVadEngine(config);
    const frames: { durationMs: number; index: number }[] = [];
    engine.reset(0);
    const times = [0, 50, 100, 150, 200, 250, 300, 350, 399, 450];
    let confirmedAt = -1;
    for (const [index, now] of times.entries()) {
      appendPreRollFrame(frames, { durationMs: 50, index }, config.preRollMs);
      const { event } = engine.processFrame({ rms: 0.2, durationMs: 50, now, playbackActive: false, suppressStartsUntil: 0 });
      if (event?.type === "speech_start") {
        confirmedAt = now;
        expect(frames[0]?.index).toBe(0);
        break;
      }
    }
    expect(confirmedAt).toBe(399);
  });

  it.each([350, 400, 600])("retains the onset through 48 kHz fallback callbacks at %i ms debounce", (debounce) => {
    const config = resolveVadConfig({ adaptiveEnabled: "0", startDebounceMs: String(debounce), preRollMs: "400" });
    const engine = new AdaptiveVadEngine(config);
    const resampler = new StreamingPcm16Resampler(48_000);
    const buffer = new Pcm16FrameBuffer();
    const frames: { durationMs: number; index: number }[] = [];
    let index = 0;
    let confirmed = false;
    engine.reset(0);
    for (let callback = 0; callback < 30 && !confirmed; callback += 1) {
      const output = resampler.push(new Float32Array(2_048).fill(0.2));
      for (const samples of buffer.push(output)) {
        const durationMs = samples.length / LIVE_PCM_SAMPLE_RATE * 1_000;
        appendPreRollFrame(frames, { durationMs, index: index++ }, config.preRollMs);
        const rms = Math.sqrt(samples.reduce((sum, sample) => sum + (sample / 32768) ** 2, 0) / samples.length);
        const { event } = engine.processFrame({ rms, durationMs, now: callback * 2_048 / 48, playbackActive: false, suppressStartsUntil: 0 });
        if (event?.type === "speech_start") {
          expect(frames[0]?.index).toBe(0);
          confirmed = true;
          break;
        }
      }
    }
    expect(confirmed).toBe(true);
  });
});
