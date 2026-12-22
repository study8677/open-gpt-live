import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  Pcm16FrameBuffer,
  StreamingPcm16Resampler
} from "./audio-pcm";

const WORKLET_SOURCE = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../public/vad-worklet.js"),
  "utf8"
);

function concatInt16(chunks: Int16Array[]): Int16Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function runFallbackResampler(
  input: Float32Array,
  inputSampleRate: number,
  batchSize: number
): Int16Array {
  const resampler = new StreamingPcm16Resampler(inputSampleRate);
  const chunks: Int16Array[] = [];
  for (let offset = 0; offset < input.length; offset += batchSize) {
    chunks.push(resampler.push(input.subarray(offset, offset + batchSize)));
  }
  return concatInt16(chunks);
}

interface WorkletMessage {
  rms: number;
  pcm: ArrayBuffer;
  sampleRate: number;
}

function runWorkletResampler(
  input: Float32Array,
  inputSampleRate: number,
  batchSize: number
): WorkletMessage[] {
  const messages: WorkletMessage[] = [];
  let ProcessorClass:
    | (new () => { process: (inputs: Float32Array[][]) => boolean })
    | undefined;

  class FakeAudioWorkletProcessor {
    port = {
      postMessage: (message: WorkletMessage) => {
        messages.push(message);
      }
    };
  }

  runInNewContext(WORKLET_SOURCE, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    Int16Array,
    Math,
    sampleRate: inputSampleRate,
    registerProcessor: (
      _name: string,
      ctor: new () => { process: (inputs: Float32Array[][]) => boolean }
    ) => {
      ProcessorClass = ctor;
    }
  });

  if (!ProcessorClass) {
    throw new Error("Expected vad-worklet.js to register a processor");
  }

  const processor = new ProcessorClass();
  for (let offset = 0; offset < input.length; offset += batchSize) {
    processor.process([[input.subarray(offset, offset + batchSize)]]);
  }
  return messages;
}

describe("StreamingPcm16Resampler", () => {
  it("converts 48 kHz float audio to 24 kHz PCM16", () => {
    const input = Float32Array.from(
      { length: 48_000 },
      (_, index) => Math.sin((index / 48_000) * Math.PI * 2 * 440) * 0.5
    );
    const output = new StreamingPcm16Resampler(48_000).push(input);

    expect(output.length).toBe(24_000);
    expect(Math.max(...output.subarray(0, 1_000))).toBeGreaterThan(15_000);
    expect(Math.min(...output.subarray(0, 1_000))).toBeLessThan(-15_000);
  });

  it("keeps fractional resampling state across input batches", () => {
    const resampler = new StreamingPcm16Resampler(44_100);
    const first = resampler.push(new Float32Array(22_050).fill(0.25));
    const second = resampler.push(new Float32Array(22_050).fill(0.25));

    expect(first.length + second.length).toBeGreaterThanOrEqual(23_999);
    expect(first.length + second.length).toBeLessThanOrEqual(24_000);
  });
});

describe("Pcm16FrameBuffer", () => {
  it("emits exact 50 ms frames without duplicating samples", () => {
    const buffer = new Pcm16FrameBuffer();
    expect(buffer.push(new Int16Array(600).fill(1))).toHaveLength(0);

    const frames = buffer.push(new Int16Array(1_800).fill(2));
    expect(frames).toHaveLength(2);
    expect(frames[0]).toHaveLength(1_200);
    expect(frames[0][599]).toBe(1);
    expect(frames[0][600]).toBe(2);
    expect(frames[1].every((sample) => sample === 2)).toBe(true);
  });

  it("discards buffered samples when cleared", () => {
    const buffer = new Pcm16FrameBuffer();
    expect(buffer.push(new Int16Array(600).fill(1))).toHaveLength(0);

    buffer.clear();
    expect(buffer.push(new Int16Array(600).fill(2))).toHaveLength(0);

    const frames = buffer.push(new Int16Array(600).fill(3));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual(
      Int16Array.from({ length: 1_200 }, (_, index) => index < 600 ? 2 : 3)
    );
  });
});

describe("88.2 kHz batch continuity", () => {
  const input = Float32Array.from(
    { length: 16_384 },
    (_, index) => Math.sin((index / 88_200) * Math.PI * 2 * 440) * 0.5
  );

  it("matches one-shot, 128-sample, and 2,048-sample output in StreamingPcm16Resampler", () => {
    const oneShot = runFallbackResampler(input, 88_200, input.length);
    const batch128 = runFallbackResampler(input, 88_200, 128);
    const batch2048 = runFallbackResampler(input, 88_200, 2_048);

    expect(oneShot.length).toBe(4_458);
    expect(batch128).toEqual(oneShot);
    expect(batch2048).toEqual(oneShot);
  });

  it("matches one-shot, 128-sample, and 2,048-sample 50ms frames in OpenGptLiveVadProcessor", () => {
    const oneShot = runWorkletResampler(input, 88_200, input.length);
    const batch128 = runWorkletResampler(input, 88_200, 128);
    const batch2048 = runWorkletResampler(input, 88_200, 2_048);

    expect(oneShot).toHaveLength(3);
    expect(batch128).toHaveLength(3);
    expect(batch2048).toHaveLength(3);
    for (const messages of [oneShot, batch128, batch2048]) {
      for (const message of messages) {
        expect(message.sampleRate).toBe(24_000);
        expect(new Int16Array(message.pcm)).toHaveLength(1_200);
      }
    }

    const oneShotPcm = concatInt16(oneShot.map((m) => new Int16Array(m.pcm)));
    const batch128Pcm = concatInt16(batch128.map((m) => new Int16Array(m.pcm)));
    const batch2048Pcm = concatInt16(batch2048.map((m) => new Int16Array(m.pcm)));

    expect(batch128Pcm).toEqual(oneShotPcm);
    expect(batch2048Pcm).toEqual(oneShotPcm);
  });

  it("preserves 44.1 kHz and 48 kHz 50ms framing across batches", () => {
    const input48k = Float32Array.from(
      { length: 4_800 },
      (_, index) => Math.sin((index / 48_000) * Math.PI * 2 * 440) * 0.5
    );
    const frames48k = runWorkletResampler(input48k, 48_000, 128);
    expect(frames48k).toHaveLength(2);
    expect(concatInt16(frames48k.map((m) => new Int16Array(m.pcm)))).toEqual(
      runFallbackResampler(input48k, 48_000, 128)
    );

    const input44k = Float32Array.from(
      { length: 4_410 },
      (_, index) => Math.sin((index / 44_100) * Math.PI * 2 * 440) * 0.5
    );
    const frames44k = runWorkletResampler(input44k, 44_100, 128);
    expect(frames44k).toHaveLength(2);
    const expected44k = runFallbackResampler(input44k, 44_100, input44k.length);
    expect(new Int16Array(frames44k[0].pcm)).toEqual(expected44k.subarray(0, 1_200));
    expect(new Int16Array(frames44k[1].pcm)).toEqual(expected44k.subarray(1_200, 2_400));
  });
});

describe("PCM16 clipping and signed-endpoint parity", () => {
  const PATTERN = [-2, -1, -0.5, 0, 0.5, 1, 2, 0];
  const EXPECTED_CYCLE = [-32768, -32768, -16384, 0, 16384, 32767, 32767, 0];
  const FRAME_SAMPLES = 1_200;

  // Duplicate each sample so 48 kHz -> 24 kHz linear resampling selects every pattern value exactly.
  const input48k = Float32Array.from({ length: FRAME_SAMPLES * 2 }, (_, index) => {
    return PATTERN[Math.floor(index / 2) % PATTERN.length];
  });
  const expectedPcm = Int16Array.from(
    { length: FRAME_SAMPLES },
    (_, index) => EXPECTED_CYCLE[index % EXPECTED_CYCLE.length]
  );

  it("clips and scales endpoints and midpoints identically in both paths", () => {
    const fallbackPcm = runFallbackResampler(input48k, 48_000, input48k.length);
    const workletMessages = runWorkletResampler(input48k, 48_000, input48k.length);

    expect(workletMessages).toHaveLength(1);
    const workletPcm = new Int16Array(workletMessages[0].pcm);

    expect(fallbackPcm).toHaveLength(FRAME_SAMPLES);
    expect(workletPcm).toHaveLength(FRAME_SAMPLES);
    expect(fallbackPcm).toEqual(expectedPcm);
    expect(workletPcm).toEqual(expectedPcm);
    expect(workletPcm).toEqual(fallbackPcm);
  });

  it("computes worklet RMS from clipped samples", () => {
    const workletMessages = runWorkletResampler(input48k, 48_000, input48k.length);

    expect(workletMessages).toHaveLength(1);
    expect(workletMessages[0].sampleRate).toBe(24_000);
    // Clipped squares per 8-sample cycle: 1 + 1 + 0.25 + 0 + 0.25 + 1 + 1 + 0 = 4.5 -> sqrt(4.5 / 8) = 0.75.
    expect(workletMessages[0].rms).toBe(0.75);
  });
});

