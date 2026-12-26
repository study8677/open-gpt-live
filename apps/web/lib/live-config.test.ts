import { describe, expect, it } from "vitest";
import {
  DEFAULT_VAD_CONFIG,
  normalizeMinimumSpeechMs,
  normalizeStartDebounceMs,
  resolveVadConfig
} from "./live-config";

describe("resolveVadConfig", () => {
  it("uses the verified defaults when public values are absent", () => {
    expect(resolveVadConfig({})).toEqual(DEFAULT_VAD_CONFIG);
  });

  it("accepts valid public values and preserves VAD hysteresis", () => {
    expect(
      resolveVadConfig({
        speechThreshold: "0.03",
        silenceThreshold: "0.02",
        startDebounceMs: "200",
        hangoverMs: "900",
        maxTurnMs: "45000",
        preRollMs: "500",
        playbackThresholdMultiplier: "3",
        playbackSuppressAfterEndMs: "400"
      })
    ).toMatchObject({
      speechThreshold: 0.03,
      silenceThreshold: 0.02,
      startDebounceMs: 200,
      hangoverMs: 900,
      maxTurnMs: 45_000,
      preRollMs: 500,
      playbackThresholdMultiplier: 3,
      playbackSuppressAfterEndMs: 400
    });
  });

  it("resolves adaptive controls and clamps the dynamic hysteresis range", () => {
    const config = resolveVadConfig({
      adaptiveEnabled: "0",
      calibrationMs: "1500",
      noiseFloorSmoothing: "0.15",
      speechNoiseMultiplier: "4",
      silenceNoiseMultiplier: "2",
      dynamicSpeechMin: "0.02",
      dynamicSpeechMax: "0.1",
      dynamicSilenceMin: "0.01",
      dynamicSilenceMax: "0.2",
      minimumSpeechMs: "450"
    });

    expect(config).toMatchObject({
      adaptiveEnabled: false,
      calibrationMs: 1_500,
      noiseFloorSmoothing: 0.15,
      speechNoiseMultiplier: 4,
      silenceNoiseMultiplier: 2,
      dynamicSpeechMin: 0.02,
      dynamicSpeechMax: 0.1,
      dynamicSilenceMin: 0.01,
      minimumSpeechMs: 450
    });
    expect(config.dynamicSilenceMax).toBeCloseTo(0.09);
  });

  it("falls back for unsafe values and never lets pre-roll exceed hangover", () => {
    const config = resolveVadConfig({
      speechThreshold: "not-a-number",
      silenceThreshold: "0.5",
      hangoverMs: "300",
      preRollMs: "900"
    });

    expect(config.speechThreshold).toBe(DEFAULT_VAD_CONFIG.speechThreshold);
    expect(config.silenceThreshold).toBeLessThan(config.speechThreshold);
    expect(config.preRollMs).toBe(300);
  });

  it("expands enabled pre-roll to hold the start and confirmation frames", () => {
    expect(resolveVadConfig({ startDebounceMs: "600", preRollMs: "400" }))
      .toMatchObject({ startDebounceMs: 600, preRollMs: 650 });
    expect(resolveVadConfig({ startDebounceMs: "0", preRollMs: "1" }))
      .toMatchObject({ startDebounceMs: 0, preRollMs: 100 });
  });

  it("bounds enabled debounce when the hangover cannot hold the required frames", () => {
    expect(resolveVadConfig({ startDebounceMs: "999", maxTurnMs: "1000", hangoverMs: "475" }))
      .toMatchObject({ startDebounceMs: 400, preRollMs: 450, maxTurnMs: 1_000 });
  });

  it("falls back to the default debounce when start debounce reaches or exceeds max turn", () => {
    expect(
      resolveVadConfig({
        startDebounceMs: "2000",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      startDebounceMs: DEFAULT_VAD_CONFIG.startDebounceMs,
      maxTurnMs: 1_000
    });

    expect(
      resolveVadConfig({
        startDebounceMs: "1000",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      startDebounceMs: DEFAULT_VAD_CONFIG.startDebounceMs,
      maxTurnMs: 1_000
    });

    expect(
      resolveVadConfig({
        startDebounceMs: "999",
        maxTurnMs: "1000",
        preRollMs: "0"
      })
    ).toMatchObject({
      startDebounceMs: 999,
      maxTurnMs: 1_000
    });
  });

  it("bounds minimum speech to max turn while allowing equality", () => {
    expect(
      resolveVadConfig({
        minimumSpeechMs: "200",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      minimumSpeechMs: 200,
      maxTurnMs: 1_000
    });

    expect(
      resolveVadConfig({
        minimumSpeechMs: "1000",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      minimumSpeechMs: 1_000,
      maxTurnMs: 1_000
    });

    expect(
      resolveVadConfig({
        minimumSpeechMs: "1500",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      minimumSpeechMs: 1_000,
      maxTurnMs: 1_000
    });

    expect(
      resolveVadConfig({
        minimumSpeechMs: "5000",
        maxTurnMs: "1000"
      })
    ).toMatchObject({
      minimumSpeechMs: 1_000,
      maxTurnMs: 1_000
    });
  });
});

describe("normalizeStartDebounceMs", () => {
  it("preserves debounce strictly below maxTurnMs and bounds direct sub-default limits", () => {
    expect(normalizeStartDebounceMs(160, 30_000)).toBe(160);
    expect(normalizeStartDebounceMs(999, 1_000)).toBe(999);
    expect(normalizeStartDebounceMs(1_000, 1_000)).toBe(
      DEFAULT_VAD_CONFIG.startDebounceMs
    );
    expect(normalizeStartDebounceMs(2_000, 1_000)).toBe(
      DEFAULT_VAD_CONFIG.startDebounceMs
    );
    expect(normalizeStartDebounceMs(120, 100)).toBe(99);
    expect(normalizeStartDebounceMs(0, 0)).toBe(0);
  });
});

describe("normalizeMinimumSpeechMs", () => {
  it("preserves values at or below maxTurnMs and clamps values above it", () => {
    expect(normalizeMinimumSpeechMs(200, 1_000)).toBe(200);
    expect(normalizeMinimumSpeechMs(1_000, 1_000)).toBe(1_000);
    expect(normalizeMinimumSpeechMs(1_500, 1_000)).toBe(1_000);
    expect(normalizeMinimumSpeechMs(5_000, 1_000)).toBe(1_000);
    expect(normalizeMinimumSpeechMs(50, 0)).toBe(0);
  });
});
