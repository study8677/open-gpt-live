import { expect, test } from "vitest";
import {
  MAX_AUDIO_BYTES,
  parseClientMessage,
  parseServerMessage,
  type ClientMessage,
  type ServerMessage
} from "./index";

const requestId = "turn";
const audio = { type: "audio.chunk", requestId, mimeType: "audio/webm", sequence: 0, chunk: "AA==" } as const;
const start = { type: "vad.speech_start", requestId, turnMode: "live", startedAt: 0.25 } as const;
const end = { type: "vad.speech_end", requestId, reason: "manual", endedAt: 2.75 } as const;
const speech = { ...audio, type: "tts.chunk", mimeType: "audio/mpeg" } as const;
const partial = { type: "transcript.partial", requestId, text: "字", sequence: 0 } as const;

const client: ClientMessage[] = [
  { type: "session.start" },
  { type: "user.text", text: "hi" },
  audio, start, end,
  { type: "interrupt" },
  { type: "playback.ack", requestId }
];
const server: ServerMessage[] = [
  { type: "session.start", sessionId: "id", status: "ready" },
  { type: "llm.delta", requestId, delta: " " },
  { type: "llm.done", requestId, reason: "interrupted" },
  partial,
  { type: "transcript.final", requestId, text: "字。" },
  { type: "tts.start", requestId, format: "mp3", mimeType: "audio/mpeg" },
  speech,
  { type: "tts.end", requestId, reason: "stop" },
  { type: "error", message: "oops" }
];

for (const [direction, parse, messages] of [
  ["client", parseClientMessage, client],
  ["server", parseServerMessage, server]
] as const) {
  test(`${direction} rejects non-JSON objects and unknown events`, () => {
    for (const value of [null, false, [], "{}", {}, { type: " " }, { type: "future" },
      Object.create(messages[0]), Object.assign(new Date(), messages[0])]) {
      expect(parse(value)).toMatchObject({ success: false, error: expect.any(String) });
    }
    expect(parse(Object.assign(Object.create(null), messages[0])).success).toBe(true);
  });

  for (const message of messages) {
    test(`${direction} ${message.type} validates each required field and removes extras`, () => {
      expect(parse({ ...message, extra: true })).toEqual({ success: true, data: message });
      for (const key of Object.keys(message)) {
        for (const value of [undefined, null, {}, false, ""]) {
          expect(parse({ ...message, [key]: value }).success, key).toBe(false);
        }
      }
    });
  }
}

test("validates optional fields when present", () => {
  for (const [parse, message, fields] of [
    [parseClientMessage, client[0], { sessionId: "s" }],
    [parseClientMessage, client[1], { requestId }],
    [parseClientMessage, audio, { turnMode: "ptt", isFinal: false }],
    [parseClientMessage, start, { rms: 0 }],
    [parseClientMessage, end, { durationMs: 2.5 }],
    [parseClientMessage, client[5], { requestId, reason: "stop" }],
    [parseClientMessage, client[6], { sequence: 1 }],
    [parseServerMessage, partial, { isStable: false }],
    [parseServerMessage, server[5], { voice: "alloy" }],
    [parseServerMessage, speech, { segmentIndex: 0, isFinal: true }],
    [parseServerMessage, server[8], { requestId }]
  ] as const) {
    const data = { ...message, ...fields };
    expect(parse(data)).toEqual({ success: true, data });
    for (const key of Object.keys(fields)) {
      expect(parse({ ...data, [key]: null }).success).toBe(false);
    }
  }
});

test("sequences and segment indices are safe integers, browser clocks can be fractional", () => {
  for (const [parse, message, key] of [
    [parseClientMessage, audio, "sequence"],
    [parseClientMessage, client[6], "sequence"],
    [parseServerMessage, speech, "sequence"],
    [parseServerMessage, speech, "segmentIndex"],
    [parseServerMessage, partial, "sequence"],
    [parseClientMessage, start, "startedAt"],
    [parseClientMessage, start, "rms"],
    [parseClientMessage, end, "endedAt"],
    [parseClientMessage, end, "durationMs"]
  ] as const) {
    const integer = key === "sequence" || key === "segmentIndex";
    for (const value of [NaN, Infinity, -Infinity, -1, "0", ...(integer ? [0.1, 2 ** 53] : [])]) {
      expect(parse({ ...message, [key]: value }).success).toBe(false);
    }
    for (const value of [0, integer ? Number.MAX_SAFE_INTEGER : 0.1]) {
      expect(parse({ ...message, [key]: value }).success).toBe(true);
    }
  }
});

test("only an audio final marker can omit data or send an empty chunk", () => {
  for (const chunk of [undefined, ""]) {
    expect(parseClientMessage({ ...audio, chunk, isFinal: true }).success).toBe(true);
    expect(parseServerMessage({ ...speech, chunk, isFinal: true }).success).toBe(false);
  }
  for (const chunk of ["A", "A===", "A==A", "AB==", "AAA==", "AA=", "a b!", "_-==",
    "A".repeat(4 * Math.ceil(MAX_AUDIO_BYTES / 3))]) {
    expect(parseClientMessage({ ...audio, chunk, isFinal: true }).success).toBe(false);
    expect(parseServerMessage({ ...speech, chunk }).success).toBe(false);
  }
  for (const chunk of ["AA", "AQI=", "AQID", "+/8=", "A".repeat(4 * Math.ceil(MAX_AUDIO_BYTES / 3) - 2) + "=="]) {
    expect(parseClientMessage({ ...audio, chunk }).success).toBe(true);
  }
});

test("bounds text and metadata and accepts only supported enum values", () => {
  expect(parseClientMessage({ ...client[1], text: "x".repeat(65536), requestId: "r".repeat(256) }).success).toBe(true);
  for (const message of [
    { ...client[1], text: "  " }, { ...client[1], text: "x".repeat(65537) },
    { ...audio, requestId: " " }, { ...audio, turnMode: "other" }, { ...start, turnMode: "ptt" },
    { ...end, reason: "other" }
  ]) expect(parseClientMessage(message).success).toBe(false);
  for (const message of [
    { ...server[0], status: "open" }, { ...speech, requestId: "r".repeat(257) },
    { ...server[2], reason: "cancelled" }, { ...server[7], reason: "invalid" }
  ]) expect(parseServerMessage(message).success).toBe(false);
  for (const reason of ["stop", "interrupted", "error"]) {
    for (const type of ["tts.end", "llm.done"]) {
      expect(parseServerMessage({ type, requestId, reason }).success).toBe(true);
    }
  }
});

test("interrupt reason is optional and limited to 256 UTF-16 code units", () => {
  const interrupt = { type: "interrupt", requestId };
  const reason = "🎤".repeat(128);
  expect(parseClientMessage({ ...interrupt, reason }).success).toBe(true);
  expect(parseClientMessage({ ...interrupt, reason: reason + "x" }).success).toBe(false);
});
