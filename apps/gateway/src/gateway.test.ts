import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { OpenAIWhisperProvider } from "@open-gpt-live/adapters";
import type {
  LLMMessage,
  LLMProvider,
  STTProvider,
  StreamingSTTEvent,
  StreamingSTTSession,
  TTSProvider
} from "@open-gpt-live/adapters";
import {
  MAX_AUDIO_BYTES,
  WS_EVENTS,
  parseServerMessage,
  type ServerMessage
} from "@open-gpt-live/protocol";
import { test, vi } from "vitest";
import { WebSocket } from "ws";
import {
  createGatewayServer,
  type GatewayLogger,
  type GatewayProviders,
  type GatewayServerOptions
} from "./gateway.js";

// Test deadlines must still fire when a test freezes gateway timers.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

test("gateway logs request-scoped STT, LLM, and TTS latency from one injected clock", async () => {
  let now = 20;
  const entries: Array<{
    event: string;
    fields: Record<string, unknown>;
  }> = [];
  const write = (event: string, fields: Record<string, unknown> = {}): void => {
    entries.push({ event, fields });
  };
  const logger: GatewayLogger = {
    info: write,
    warn: write,
    error: write
  };
  const stt: STTProvider = {
    async transcribe() {
      now = 60;
      return { text: "measured speech" };
    }
  };
  const llm: LLMProvider = {
    async *streamText() {
      now = 100;
      yield { delta: "measured answer" };
    }
  };
  const tts: TTSProvider = {
    async *synthesize() {
      now = 140;
      yield audioOutput([1, 2, 3]);
    }
  };

  await withGateway(
    defaultProviders({ stt, llm, tts }),
    { now: () => now, logger },
    async (client) => {
      client.send(audioChunk("latency-voice", [1, 2], 0, true, "ptt"));
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.TTS_END &&
          message.requestId === "latency-voice"
      );
    }
  );

  expectLog(entries, "latency.stt", "latency-voice", {
    requestKind: "ptt",
    sttPath: "batch",
    outcome: "completed",
    sttFinalMs: 40,
    sttTotalMs: 40
  });
  expectLog(entries, "latency.llm_first_delta", "latency-voice", {
    llmFirstDeltaMs: 40,
    inputReadyToFirstLlmMs: 40
  });
  expectLog(entries, "latency.tts_first_chunk", "latency-voice", {
    ttsFirstChunkMs: 40,
    llmFirstToTtsFirstChunkMs: 40,
    speechEndToFirstTtsChunkMs: 120
  });
  expectLog(entries, "request.finished", "latency-voice", {
    stage: "done",
    requestTotalMs: 120
  });
});

test("gateway latency logs use text request start when STT does not apply", async () => {
  let now = 10;
  const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const logger = captureLogger(entries);
  const llm: LLMProvider = {
    async *streamText() {
      now = 30;
      yield { delta: "text answer" };
    }
  };
  const tts: TTSProvider = {
    async *synthesize() {
      now = 50;
      yield audioOutput([1]);
    }
  };

  await withGateway(
    defaultProviders({ llm, tts }),
    { now: () => now, logger },
    async (client) => {
      client.send({
        type: WS_EVENTS.USER_TEXT,
        requestId: "latency-text",
        text: "measure text"
      });
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.TTS_END &&
          message.requestId === "latency-text"
      );
    }
  );

  assert.equal(
    entries.some(
      (entry) =>
        entry.event === "latency.stt" &&
        entry.fields.requestId === "latency-text"
    ),
    false
  );
  expectLog(entries, "latency.llm_first_delta", "latency-text", {
    requestKind: "text",
    llmFirstDeltaMs: 20,
    inputReadyToFirstLlmMs: 20
  });
  expectLog(entries, "latency.tts_first_chunk", "latency-text", {
    requestKind: "text",
    ttsFirstChunkMs: 20,
    llmFirstToTtsFirstChunkMs: 20
  });
  expectLog(entries, "request.finished", "latency-text", {
    requestKind: "text",
    stage: "done",
    requestTotalMs: 40
  });
});

test("gateway latency logs cover live streaming partial and final transcription", async () => {
  let now = 0;
  const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const session = new MockStreamingSTTSession("live partial", "live final", () => {
    now = 160;
  });
  const llm: LLMProvider = {
    async *streamText() {
      now = 200;
      yield { delta: "live answer" };
    }
  };

  await withGateway(
    defaultProviders({
      llm,
      streamingStt: {
        async createSession() {
          return session;
        }
      }
    }),
    { now: () => now, logger: captureLogger(entries) },
    async (client) => {
      client.send({
        type: WS_EVENTS.VAD_SPEECH_START,
        requestId: "latency-live",
        turnMode: "live",
        startedAt: 0
      });
      client.send(
        audioChunk(
          "latency-live",
          [1, 0],
          0,
          false,
          "live",
          "audio/pcm;rate=24000"
        )
      );
      await waitUntil(() => session.appended.length === 1);
      now = 100;
      client.send({
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: "latency-live",
        endedAt: 100,
        reason: "silence"
      });
      await client.waitFor(isDone("latency-live", "stop"));
    }
  );

  expectLog(entries, "latency.stt", "latency-live", {
    requestKind: "live",
    sttPath: "realtime",
    outcome: "completed",
    sttFirstPartialMs: 160,
    sttFinalMs: 60,
    sttTotalMs: 160
  });
  expectLog(entries, "latency.llm_first_delta", "latency-live", {
    requestKind: "live",
    llmFirstDeltaMs: 40,
    inputReadyToFirstLlmMs: 40
  });
});

test("interrupted and errored latency logs retain completed milestones", async () => {
  let now = 0;
  let llmCalls = 0;
  const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      llmCalls += 1;
      if (llmCalls === 1) {
        now = 20;
        yield { delta: "started" };
        await waitForAbort(options?.signal);
        return;
      }
      now = 100;
      yield { delta: "before tts error" };
    }
  };
  const tts: TTSProvider = {
    synthesize() {
      now = 130;
      throw new Error("measured tts error");
    }
  };

  await withGateway(
    defaultProviders({ llm, tts }),
    { now: () => now, logger: captureLogger(entries) },
    async (client) => {
      client.send({
        type: WS_EVENTS.USER_TEXT,
        requestId: "latency-interrupted",
        text: "interrupt this"
      });
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.LLM_DELTA &&
          message.requestId === "latency-interrupted"
      );
      now = 40;
      client.send({
        type: WS_EVENTS.INTERRUPT,
        requestId: "latency-interrupted",
        reason: "test interrupt"
      });
      await client.waitFor(isDone("latency-interrupted", "interrupted"));

      now = 80;
      client.send({
        type: WS_EVENTS.USER_TEXT,
        requestId: "latency-error",
        text: "trigger tts error"
      });
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.TTS_END &&
          message.requestId === "latency-error" &&
          message.reason === "error"
      );
    }
  );

  expectLog(entries, "request.finished", "latency-interrupted", {
    stage: "interrupted",
    requestTotalMs: 40,
    llmFirstDeltaMs: 20,
    inputReadyToFirstLlmMs: 20
  });
  expectLog(entries, "request.finished", "latency-error", {
    stage: "error",
    requestTotalMs: 50,
    llmFirstDeltaMs: 20,
    inputReadyToFirstLlmMs: 20
  });
});

test("gateway exposes a no-store health endpoint", async () => {
  const server = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    providers: defaultProviders(),
    healthDetails: { version: "test", realtimeStt: false }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/healthz`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok");
    assert.equal(body.service, "open-gpt-live-gateway");
    assert.equal(body.connections, 0);
    assert.equal(body.version, "test");
    assert.equal(body.realtimeStt, false);
    assert.equal(typeof body.uptimeSeconds, "number");
  } finally {
    await server.close();
  }
});

test("client deadlines still report received messages while gateway timers are frozen", async () => {
  await withGateway(defaultProviders(), {}, async (client) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await assert.rejects(client.waitFor(() => false, 0), /Timed out.*Received: .*session.start/);
      await barrier(client);
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

test("gateway returns deterministic errors for malformed client messages", async () => {
  await withGateway(defaultProviders(), {}, async (client) => {
    client.sendRaw("{");
    await client.waitFor(
      (message) =>
        message.type === "error" && message.message === "Invalid JSON message"
    );

    client.send({ type: "future.event" });
    await client.waitFor(
      (message) =>
        message.type === "error" &&
        message.message.includes("unsupported message type: future.event")
    );

    client.send({ type: WS_EVENTS.USER_TEXT, requestId: "missing-text" });
    await client.waitFor(
      (message) =>
        message.type === "error" &&
        message.message.includes("user.text text must be a string")
    );
  });
});

test("oversized text returns a protocol-valid error scoped to the rejected request", async () => {
  await withGateway(defaultProviders(), {}, async (client) => {
    const requestId = "r".repeat(256);
    client.send({ type: "user.text", requestId, text: "x".repeat(65_537) });
    const error = await client.waitFor((message) => message.type === "error");
    assert.ok(error.type === "error");
    assert.equal(error.requestId, requestId);
    assert.match(error.message, /65536/);
    assert.equal(parseServerMessage(error).success, true);
    client.send({ type: "user.text", requestId: "retry", text: "ok" });
    await client.waitFor(isDone("retry", "stop"));
  });
});

test("invalid and duplicate text cannot cancel an active LLM or audio turn or echo invalid IDs", async () => {
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      yield { delta: "started" };
      await waitForAbort(options?.signal);
    }
  };
  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({ type: "user.text", requestId: "active", text: "hi" });
    await client.waitFor((message) => message.type === "llm.delta");
    client.send({ type: "user.text", requestId: "active", text: "duplicate" });
    for (const requestId of ["active", "  ", "x".repeat(257), 42]) {
      client.send({ type: "user.text", requestId, text: "" });
    }
    await barrier(client);
    assert.deepEqual(typesFor(client.messages, "active"), ["llm.delta"]);
    client.send({ type: "interrupt", requestId: "active" });
    await client.waitFor(isDone("active", "interrupted"));
    client.send(audioChunk("audio", [1], 0, false, "ptt"));
    client.send({ type: "user.text", requestId: "audio", text: "duplicate" });
    client.send({ type: "user.text", requestId: "audio", text: "" });
    await barrier(client, "checked-audio");
    assert.deepEqual(typesFor(client.messages, "audio"), []);
    const errors = client.messages.filter((message) => message.type === "error");
    assert.equal(errors.length, 5);
    for (const error of errors) assert.ok(!("requestId" in error));
  });
});

test("whitespace-only provider errors remain valid request-scoped server events", async () => {
  const llm: LLMProvider = {
    streamText() { throw new Error("  \n\t  "); }
  };
  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({ type: "user.text", requestId: "blank", text: "hi" });
    const error = await client.waitFor((message) => message.type === "error");
    assert.deepEqual(parseServerMessage(error), {
      success: true,
      data: { type: "error", requestId: "blank", message: "Unknown gateway error" }
    });
    await client.waitFor(isDone("blank", "error"));
  });
});

test("a malformed WebSocket frame cannot terminate the gateway process", async () => {
  const server = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    providers: defaultProviders()
  });
  const rawSocket = createConnection({ host: "127.0.0.1", port: server.port });
  rawSocket.on("error", () => undefined);

  try {
    await once(rawSocket, "connect");
    rawSocket.write(
      [
        "GET / HTTP/1.1",
        `Host: 127.0.0.1:${server.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "",
        ""
      ].join("\r\n")
    );
    const [handshake] = (await once(rawSocket, "data")) as [Buffer];
    assert.match(handshake.toString(), /^HTTP\/1\.1 101 /);

    const rejected = Promise.race([
      once(rawSocket, "data"),
      once(rawSocket, "close")
    ]);
    // FIN + RSV1 + text with no negotiated extension. The empty payload is
    // correctly masked, so RSV1 is the protocol violation under test.
    rawSocket.write(Buffer.from([0xc1, 0x80, 0, 0, 0, 0]));
    await rejected;
    rawSocket.destroy();

    const healthyClient = await TestClient.connect(server.port);
    try {
      healthyClient.send({
        type: WS_EVENTS.USER_TEXT,
        requestId: "after-malformed-frame",
        text: "still alive"
      });
      await healthyClient.waitFor(isDone("after-malformed-frame", "stop"));
    } finally {
      await healthyClient.close();
    }
  } finally {
    rawSocket.destroy();
    await server.close();
  }
});

test("text turns preserve event order and connection history", async () => {
  const calls: LLMMessage[][] = [];
  const llm: LLMProvider = {
    async *streamText(messages) {
      calls.push(messages.map((message) => ({ ...message })));
      yield { delta: calls.length === 1 ? "first reply" : "second reply" };
    }
  };

  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "text-1",
      text: "hello"
    });
    await client.waitFor(isDone("text-1", "stop"));

    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "text-2",
      text: "again"
    });
    await client.waitFor(isDone("text-2", "stop"));

    assert.deepEqual(typesFor(client.messages, "text-1"), [
      WS_EVENTS.LLM_DELTA,
      WS_EVENTS.LLM_DONE
    ]);
    assert.deepEqual(
      calls[1]?.map(({ role, content }) => `${role}:${content}`),
      [
        "system:You are OpenGPT Live, a concise realtime AI assistant. Answer clearly and keep context from the conversation.",
        "user:hello",
        "assistant:first reply",
        "user:again"
      ]
    );
  });
});

test("push-to-talk chunks aggregate before final transcription", async () => {
  const audioInputs: number[][] = [];
  const stt: STTProvider = {
    async transcribe(input) {
      audioInputs.push([...input.data]);
      return { text: "spoken words" };
    }
  };

  await withGateway(defaultProviders({ stt }), {}, async (client) => {
    client.send(audioChunk("ptt-1", [1, 2], 0, false, "ptt"));
    client.send(audioChunk("ptt-1", [3, 4], 1, true, "ptt"));

    await client.waitFor(isDone("ptt-1", "stop"));
    assert.deepEqual(audioInputs, [[1, 2, 3, 4]]);
    assert.deepEqual(typesFor(client.messages, "ptt-1"), [
      WS_EVENTS.TRANSCRIPT_FINAL,
      WS_EVENTS.LLM_DELTA,
      WS_EVENTS.LLM_DONE
    ]);
  });
});

test("hosted batch STT uses the supported model for push-to-talk and Realtime fallback", async () => {
  const requests: Array<{ url: string; model: FormDataEntryValue | null; file: File }> = [];
  vi.stubEnv("STT_MODEL", "");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const form = await new Request(url, init).formData();
    const file = form.get("file");
    assert.ok(file instanceof File);
    requests.push({ url, model: form.get("model"), file });
    return Response.json({ text: "hosted transcript", languages: [{ code: "en" }] });
  }));
  try {
    const stt = new OpenAIWhisperProvider({
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1"
    });
    const providers = defaultProviders({
      stt,
      streamingStt: {
        async createSession() {
          throw new Error("realtime unavailable");
        }
      }
    });
    await withGateway(providers, {}, async (client) => {
      client.send(audioChunk("hosted-ptt", [1, 2], 0, false, "ptt"));
      client.send(audioChunk("hosted-ptt", [3, 4], 1, true, "ptt"));
      await client.waitFor(isDone("hosted-ptt", "stop"));

      liveStart(client, "hosted-fallback");
      client.send(audioChunk("hosted-fallback", [1, 0, 2, 0], 0, false, "live", "audio/pcm;rate=24000"));
      liveEnd(client, "hosted-fallback");
      await client.waitFor(isDone("hosted-fallback", "stop"));

      for (const requestId of ["hosted-ptt", "hosted-fallback"]) {
        const final = client.messages.find(
          (message) => message.type === WS_EVENTS.TRANSCRIPT_FINAL && message.requestId === requestId
        );
        assert.equal(final?.type === WS_EVENTS.TRANSCRIPT_FINAL ? final.text : undefined, "hosted transcript");
      }
    });
    assert.deepEqual(requests.map(({ url, model, file }) => [url, model, file.type]), [
      ["https://api.openai.com/v1/audio/transcriptions", "gpt-transcribe", "audio/webm"],
      ["https://api.openai.com/v1/audio/transcriptions", "gpt-transcribe", "audio/wav"]
    ]);
    assert.deepEqual([...new Uint8Array(await requests[0].file.arrayBuffer())], [1, 2, 3, 4]);
    const wav = Buffer.from(await requests[1].file.arrayBuffer());
    assert.equal(wav.subarray(0, 4).toString(), "RIFF");
    assert.deepEqual([...wav.subarray(44)], [1, 0, 2, 0]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("hosted batch STT cancellation, empty and failed transcripts leave subsequent requests usable", async () => {
  let cancellationSignal: AbortSignal | undefined;
  vi.stubEnv("STT_MODEL", "");
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const request = fetch.mock.calls.length;
    if (request === 1) {
      cancellationSignal = init.signal ?? undefined;
      await waitForAbort(cancellationSignal);
      return Response.json({ text: "late transcript" });
    }
    if (request === 2) return Response.json({ text: " ", languages: [] });
    if (request === 3) return new Response("unavailable", { status: 503 });
    return Response.json({ text: "recovered", languages: [{ code: "en" }] });
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const stt = new OpenAIWhisperProvider({
      apiKey: "test-key",
      baseUrl: "https://api.openai.com/v1"
    });
    await withGateway(defaultProviders({ stt }), {}, async (client) => {
      client.send(audioChunk("hosted-cancel", [1], 0, true, "ptt"));
      await waitUntil(() => !!cancellationSignal);
      client.send({ type: WS_EVENTS.INTERRUPT, requestId: "hosted-cancel", reason: "cancel" });
      await barrier(client, "hosted-cancellation-complete");
      assert.equal(cancellationSignal?.aborted, true);

      client.send(audioChunk("hosted-empty", [2], 0, true, "ptt"));
      await client.waitFor(isDone("hosted-empty", "error"));
      client.send(audioChunk("hosted-failed", [3], 0, true, "ptt"));
      await client.waitFor(isDone("hosted-failed", "error"));
      client.send(audioChunk("hosted-retry", [4], 0, true, "ptt"));
      await client.waitFor(isDone("hosted-retry", "stop"));

      const finals = client.messages.filter((message) => message.type === WS_EVENTS.TRANSCRIPT_FINAL);
      assert.deepEqual(finals.map((message) => [message.requestId, message.text]), [
        ["hosted-retry", "recovered"]
      ]);
    });
    assert.equal(fetch.mock.calls.length, 4);
    for (const [url, init] of fetch.mock.calls) {
      assert.equal(url, "https://api.openai.com/v1/audio/transcriptions");
      assert.ok(init.body instanceof FormData);
      assert.equal(init.body.get("model"), "gpt-transcribe");
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

test("oversized audio is rejected and its turn state is cleared", async () => {
  const audioInputs: number[][] = [];
  const stt: STTProvider = {
    async transcribe(input) {
      audioInputs.push([...input.data]);
      return { text: "small audio" };
    }
  };

  await withGateway(
    defaultProviders({ stt }),
    { maxAudioTurnBytes: 4 },
    async (client) => {
      client.send(audioChunk("limit-1", [1, 2, 3, 4, 5], 0, true, "ptt"));
      await client.waitFor(isDone("limit-1", "error"));

      client.send(audioChunk("limit-1", [9], 0, true, "ptt"));
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.TRANSCRIPT_FINAL &&
          message.requestId === "limit-1"
      );

      assert.deepEqual(audioInputs, [[9]]);
      const error = client.messages.find(
        (message) =>
          message.type === "error" && message.requestId === "limit-1"
      );
      assert.equal(
        error?.type === "error" ? error.message : undefined,
        "Audio turn is too large to transcribe"
      );
    }
  );
});

test("live chunks are dispatched before speech end and emit partial then final text", async () => {
  const audioInputs: number[][] = [];
  let nowCalls = 0;
  const stt: STTProvider = {
    async transcribe(input) {
      audioInputs.push([...input.data]);
      return { text: audioInputs.length === 1 ? "partial" : "final" };
    }
  };

  await withGateway(
    defaultProviders({ stt }),
    {
      now: () => (nowCalls++ === 0 ? 0 : 3_000),
      livePartialInitialIntervalMs: 1,
      livePartialLongTurnIntervalMs: 1,
      livePartialLongTurnAfterMs: 10_000
    },
    async (client) => {
      client.send({
        type: WS_EVENTS.VAD_SPEECH_START,
        requestId: "live-1",
        turnMode: "live",
        startedAt: 0
      });
      client.send(audioChunk("live-1", [7, 8], 0, false, "live"));
      await client.waitFor(
        (message) =>
          message.type === WS_EVENTS.TRANSCRIPT_PARTIAL &&
          message.requestId === "live-1"
      );
      client.send({
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: "live-1",
        endedAt: 3_100,
        reason: "silence"
      });

      await client.waitFor(isDone("live-1", "stop"));
      assert.deepEqual(audioInputs, [
        [7, 8],
        [7, 8]
      ]);
      assert.deepEqual(typesFor(client.messages, "live-1"), [
        WS_EVENTS.TRANSCRIPT_PARTIAL,
        WS_EVENTS.TRANSCRIPT_FINAL,
        WS_EVENTS.LLM_DELTA,
        WS_EVENTS.LLM_DONE
      ]);
    }
  );
});

test("live PCM is appended to streaming STT and uses its partial and final transcript", async () => {
  const session = new MockStreamingSTTSession("你好", "你好，世界");
  let batchCalls = 0;
  const providers = defaultProviders({
    stt: {
      async transcribe() {
        batchCalls += 1;
        return { text: "batch fallback" };
      }
    },
    streamingStt: {
      async createSession() {
        return session;
      }
    }
  });

  await withGateway(providers, {}, async (client) => {
    client.send({
      type: WS_EVENTS.VAD_SPEECH_START,
      requestId: "streaming-live",
      turnMode: "live",
      startedAt: 1
    });
    client.send(
      audioChunk(
        "streaming-live",
        [1, 0, 2, 0],
        0,
        false,
        "live",
        "audio/pcm;rate=24000"
      )
    );
    client.send(
      audioChunk(
        "streaming-live",
        [],
        1,
        true,
        "live",
        "audio/pcm;rate=24000"
      )
    );
    client.send({
      type: WS_EVENTS.VAD_SPEECH_END,
      requestId: "streaming-live",
      endedAt: 100,
      reason: "silence"
    });

    await client.waitFor(isDone("streaming-live", "stop"));
    assert.deepEqual(session.appended, [[1, 0, 2, 0]]);
    assert.equal(session.commits, 1);
    assert.equal(batchCalls, 0);
    assert.deepEqual(typesFor(client.messages, "streaming-live"), [
      WS_EVENTS.TRANSCRIPT_PARTIAL,
      WS_EVENTS.TRANSCRIPT_FINAL,
      WS_EVENTS.LLM_DELTA,
      WS_EVENTS.LLM_DONE
    ]);
  });
});

test("failed streaming STT falls back to a valid PCM WAV batch transcription", async () => {
  const inputs: Array<{ data: Uint8Array; mimeType: string; filename?: string }> = [];
  const latencyEntries: Array<{
    event: string;
    fields: Record<string, unknown>;
  }> = [];
  const providers = defaultProviders({
    stt: {
      async transcribe(input) {
        inputs.push(input);
        return { text: "batch recovered" };
      }
    },
    streamingStt: {
      async createSession() {
        throw new Error("realtime unavailable");
      }
    }
  });

  await withGateway(
    providers,
    { logger: captureLogger(latencyEntries) },
    async (client) => {
    client.send({
      type: WS_EVENTS.VAD_SPEECH_START,
      requestId: "streaming-fallback",
      turnMode: "live",
      startedAt: 1
    });
    client.send(
      audioChunk(
        "streaming-fallback",
        [1, 0, 2, 0],
        0,
        false,
        "live",
        "audio/pcm;rate=24000"
      )
    );
    client.send({
      type: WS_EVENTS.VAD_SPEECH_END,
      requestId: "streaming-fallback",
      endedAt: 100,
      reason: "silence"
    });

    await client.waitFor(isDone("streaming-fallback", "stop"));
    assert.ok(inputs.length >= 1);
    const finalInput = inputs.at(-1);
    assert.equal(finalInput?.mimeType, "audio/wav");
    assert.equal(finalInput?.filename, "recording.wav");
    assert.equal(
      Buffer.from(finalInput?.data ?? []).subarray(0, 4).toString(),
      "RIFF"
    );
    assert.equal(finalInput?.data.byteLength, 48);
    }
  );
  expectLog(latencyEntries, "latency.stt", "streaming-fallback", {
    requestKind: "live",
    sttPath: "batch_fallback",
    outcome: "completed"
  });
});

test("an empty realtime transcript falls back to batch STT", async () => {
  const session = new MockStreamingSTTSession("", "");
  let batchCalls = 0;
  await withGateway(
    defaultProviders({
      streamingStt: {
        async createSession() {
          return session;
        }
      },
      stt: {
        async transcribe() {
          batchCalls += 1;
          return { text: "batch transcript" };
        }
      }
    }),
    {},
    async (client) => {
      client.send({
        type: WS_EVENTS.VAD_SPEECH_START,
        requestId: "empty-realtime",
        turnMode: "live",
        startedAt: 1
      });
      client.send(
        audioChunk(
          "empty-realtime",
          [1, 0],
          0,
          false,
          "live",
          "audio/pcm;rate=24000"
        )
      );
      client.send({
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: "empty-realtime",
        endedAt: 100,
        reason: "silence"
      });

      await client.waitFor(isDone("empty-realtime", "stop"));
      assert.equal(batchCalls, 1);
      const final = client.messages.find(
        (message) =>
          message.type === WS_EVENTS.TRANSCRIPT_FINAL &&
          message.requestId === "empty-realtime"
      );
      assert.equal(
        final?.type === WS_EVENTS.TRANSCRIPT_FINAL ? final.text : undefined,
        "batch transcript"
      );
    }
  );
});

test("a cancelled live turn never reaches STT or LLM and releases its request id", async () => {
  let sttCalls = 0;
  let llmCalls = 0;
  const providers = defaultProviders({
    stt: {
      async transcribe() {
        sttCalls += 1;
        return { text: "new turn" };
      }
    },
    llm: {
      async *streamText() {
        llmCalls += 1;
        yield { delta: "reply" };
      }
    }
  });

  await withGateway(providers, {}, async (client) => {
    client.send({
      type: WS_EVENTS.VAD_SPEECH_START,
      requestId: "cancelled-live",
      turnMode: "live",
      startedAt: 1
    });
    client.send(audioChunk("cancelled-live", [1, 0], 0, false, "live"));
    client.send({
      type: WS_EVENTS.VAD_SPEECH_END,
      requestId: "cancelled-live",
      endedAt: 10,
      reason: "cancelled"
    });
    await barrier(client);
    assert.equal(sttCalls, 0);
    assert.equal(llmCalls, 0);

    client.send(audioChunk("cancelled-live", [9], 0, true, "ptt"));
    await client.waitFor(isDone("cancelled-live", "stop"));
    assert.equal(sttCalls, 1);
    assert.equal(llmCalls, 1);
  });
});

test("interrupt clears an unfinished push-to-talk audio turn", async () => {
  const inputs: number[][] = [];
  const providers = defaultProviders({
    stt: {
      async transcribe(input) {
        inputs.push([...input.data]);
        return { text: "clean turn" };
      }
    }
  });

  await withGateway(providers, {}, async (client) => {
    client.send(audioChunk("cancelled-ptt", [1, 2], 0, false, "ptt"));
    client.send({
      type: WS_EVENTS.INTERRUPT,
      requestId: "cancelled-ptt",
      reason: "cancel recording"
    });
    client.send(audioChunk("cancelled-ptt", [9], 0, true, "ptt"));
    await client.waitFor(isDone("cancelled-ptt", "stop"));
    assert.deepEqual(inputs, [[9]]);
  });
});

test("interrupt after realtime commit does not trigger batch STT fallback", async () => {
  const session = new HangingStreamingSTTSession();
  let batchCalls = 0;
  let llmCalls = 0;
  await withGateway(
    defaultProviders({
      streamingStt: {
        async createSession() {
          return session;
        }
      },
      stt: {
        async transcribe() {
          batchCalls += 1;
          return { text: "should not run" };
        }
      },
      llm: {
        async *streamText() {
          llmCalls += 1;
          yield { delta: "should not run" };
        }
      }
    }),
    { streamingSttFinalTimeoutMs: 30 },
    async (client) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        client.send({
          type: WS_EVENTS.VAD_SPEECH_START,
          requestId: "cancel-after-commit",
          turnMode: "live",
          startedAt: 1
        });
        client.send(
          audioChunk(
            "cancel-after-commit",
            [1, 0],
            0,
            false,
            "live",
            "audio/pcm;rate=24000"
          )
        );
        client.send({
          type: WS_EVENTS.VAD_SPEECH_END,
          requestId: "cancel-after-commit",
          endedAt: 10,
          reason: "silence"
        });
        await barrier(client, "committed");
        assert.equal(session.commits, 1);
        client.send({
          type: WS_EVENTS.INTERRUPT,
          requestId: "cancel-after-commit",
          reason: "user cancelled"
        });
        await barrier(client, "cancelled");
        assert.equal(vi.getTimerCount(), 0);
        await vi.advanceTimersByTimeAsync(60);
        assert.equal(batchCalls, 0);
        assert.equal(llmCalls, 0);
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

test("interrupt aborts an active LLM request exactly once", async () => {
  let aborted = false;
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      yield { delta: "started" };
      await waitForAbort(options?.signal);
      aborted = options?.signal?.aborted ?? false;
    }
  };

  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "interrupt-1",
      text: "keep talking"
    });
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.LLM_DELTA &&
        message.requestId === "interrupt-1"
    );
    client.send({ type: WS_EVENTS.INTERRUPT, reason: "test" });
    await client.waitFor(isDone("interrupt-1", "interrupted"));
    await waitUntil(() => aborted);

    assert.equal(
      client.messages.filter(
        (message) =>
          message.type === WS_EVENTS.LLM_DONE &&
          message.requestId === "interrupt-1"
      ).length,
      1
    );
  });
});

test("a new user request interrupts the old run and starts a clean run", async () => {
  let callIndex = 0;
  let firstAborted = false;
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      const index = callIndex++;
      if (index === 0) {
        yield { delta: "old" };
        await waitForAbort(options?.signal);
        firstAborted = options?.signal?.aborted ?? false;
        return;
      }
      yield { delta: "new" };
    }
  };

  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "old-run",
      text: "old"
    });
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.LLM_DELTA && message.requestId === "old-run"
    );
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "new-run",
      text: "new"
    });

    await client.waitFor(isDone("old-run", "interrupted"));
    await client.waitFor(isDone("new-run", "stop"));
    await waitUntil(() => firstAborted);
    assert.equal(callIndex, 2);
  });
});

test("TTS chunks have monotonic sequence and ordered terminal events", async () => {
  const tts: TTSProvider = {
    async *synthesize() {
      yield audioOutput([1, 2]);
      yield audioOutput([3, 4]);
    }
  };

  await withGateway(defaultProviders({ tts }), {}, async (client) => {
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "tts-1",
      text: "speak"
    });
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END && message.requestId === "tts-1"
    );

    const messages = client.messages.filter(
      (message) => "requestId" in message && message.requestId === "tts-1"
    );
    assert.deepEqual(messages.map((message) => message.type), [
      WS_EVENTS.LLM_DELTA,
      WS_EVENTS.LLM_DONE,
      WS_EVENTS.TTS_START,
      WS_EVENTS.TTS_CHUNK,
      WS_EVENTS.TTS_END
    ]);
    const chunks = messages.filter(
      (message) => message.type === WS_EVENTS.TTS_CHUNK
    );
    assert.deepEqual(
      chunks.map((message) => message.sequence),
      [0]
    );
    assert.deepEqual(
      chunks.map((message) => message.isFinal),
      [true]
    );
    assert.deepEqual(
      chunks.map((message) => [...Buffer.from(message.chunk, "base64")]),
      [[1, 2, 3, 4]]
    );
  });
});

test.each([
  {
    name: "punctuation after the maximum",
    deltas: ["a".repeat(260) + "."],
    expected: ["a".repeat(240), "a".repeat(20) + "."]
  },
  {
    name: "earlier punctuation before a later over-limit boundary",
    deltas: ["a".repeat(130) + "." + "b".repeat(151) + "."],
    expected: ["a".repeat(130) + ".", "b".repeat(151) + "."]
  },
  {
    name: "exact-boundary emoji",
    deltas: ["a".repeat(238) + "😀" + "end"],
    expected: ["a".repeat(238) + "😀", "end"]
  },
  {
    name: "emoji across a forced boundary",
    deltas: ["a".repeat(239) + "😀" + "end"],
    expected: ["a".repeat(239), "😀end"]
  },
  {
    name: "emoji split across streamed deltas",
    deltas: ["a".repeat(239) + "\ud83d", "\ude00end"],
    expected: ["a".repeat(239), "😀end"]
  },
  {
    name: "punctuation followed by whitespace beyond the maximum",
    deltas: ["a".repeat(239) + ".   end"],
    expected: ["a".repeat(239) + ".", "end"]
  },
  {
    name: "multiple punctuation-free segments",
    deltas: ["a".repeat(485)],
    expected: ["a".repeat(240), "a".repeat(240), "a".repeat(5)]
  },
  {
    name: "regular sentence splitting",
    deltas: ["a".repeat(30) + ". " + "b".repeat(30) + "! End"],
    expected: ["a".repeat(30) + ". " + "b".repeat(30) + "!", "End"]
  }
])("TTS segments respect length and Unicode boundaries: $name", async ({ deltas, expected }) => {
  const spoken: string[] = [];
  const llm: LLMProvider = {
    async *streamText() {
      for (const delta of deltas) yield { delta };
    }
  };
  const tts: TTSProvider = {
    async *synthesize({ text }) {
      spoken.push(text);
      yield audioOutput([1]);
    }
  };

  await withGateway(defaultProviders({ llm, tts }), {}, async (client) => {
    client.send({ type: WS_EVENTS.USER_TEXT, requestId: "segments", text: "speak" });
    await client.waitFor(
      (message) => message.type === WS_EVENTS.TTS_END && message.requestId === "segments"
    );
    assert.deepEqual(spoken, expected);
    assert.ok(spoken.every((segment) => segment.length <= 240 && Buffer.from(segment, "utf8").toString("utf8") === segment));
    assert.equal(spoken.join("").replace(/\s/g, ""), deltas.join("").replace(/\s/g, ""));
    const chunks = client.messages.filter(
      (message) => message.type === WS_EVENTS.TTS_CHUNK
    );
    assert.deepEqual(chunks.map((chunk) => chunk.sequence), expected.map((_, index) => index));
  });
});

test("a one-unit TTS limit still preserves an indivisible surrogate pair", async () => {
  const spoken: string[] = [];
  const llm: LLMProvider = {
    async *streamText() {
      yield { delta: "\ud83d" };
      yield { delta: "\ude00x" };
    }
  };
  const tts: TTSProvider = {
    async *synthesize({ text }) {
      spoken.push(text);
      yield audioOutput([1]);
    }
  };
  await withGateway(defaultProviders({ llm, tts }), {
    ttsSegmentMinLength: 1, ttsSegmentMaxLength: 1
  }, async (client) => {
    client.send({ type: WS_EVENTS.USER_TEXT, requestId: "tiny-segment", text: "speak" });
    await client.waitFor(
      (message) => message.type === WS_EVENTS.TTS_END && message.requestId === "tiny-segment"
    );
    assert.deepEqual(spoken, ["😀", "x"]);
  });
});

test("STT errors terminate the turn and allow the request id to be reused", async () => {
  let calls = 0;
  const stt: STTProvider = {
    async transcribe() {
      calls += 1;
      if (calls === 1) throw new Error("mock STT failed");
      return { text: "recovered" };
    }
  };

  await withGateway(defaultProviders({ stt }), {}, async (client) => {
    client.send(audioChunk("stt-error", [1], 0, true, "ptt"));
    await client.waitFor(isDone("stt-error", "error"));
    client.send(audioChunk("stt-error", [2], 0, true, "ptt"));
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.TRANSCRIPT_FINAL &&
        message.requestId === "stt-error"
    );
    assert.equal(calls, 2);
  });
});

test("LLM errors clear the active run before the next request", async () => {
  let calls = 0;
  const llm: LLMProvider = {
    async *streamText() {
      calls += 1;
      if (calls === 1) throw new Error("mock LLM failed");
      yield { delta: "recovered" };
    }
  };

  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "llm-error",
      text: "fail"
    });
    await client.waitFor(isDone("llm-error", "error"));
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "llm-retry",
      text: "retry"
    });
    await client.waitFor(isDone("llm-retry", "stop"));
    assert.equal(calls, 2);
    assert.equal(typesFor(client.messages, "llm-error").at(-1), WS_EVENTS.LLM_DONE);
  });
});

test("the gateway rejects a malformed speech capability", async () => {
  await withGateway(defaultProviders(), {}, async (client) => {
    client.send({ type: WS_EVENTS.SESSION_START, speechOnlyErrors: "true" });
    await client.waitFor((m) => m.type === "error" && m.message.includes("speechOnlyErrors"));
  });
});

test.each(["early", "late", "interrupt"])(
  "legacy browser transcript and history stay consistent after speech fails (%s)",
  async (scenario) => {
    const calls: LLMMessage[][] = [];
    let release!: () => void;
    const secondDelta = new Promise<void>((resolve) => { release = resolve; });
    const llm: LLMProvider = {
      async *streamText(messages, options) {
        calls.push([...messages]);
        if (calls.length > 1) {
          yield { delta: "Retry." };
          return;
        }
        yield { delta: "First. " };
        if (scenario !== "late") {
          await Promise.race([secondDelta, waitForAbort(options?.signal)]);
        }
        if (!options?.signal?.aborted) yield { delta: "Second." };
      }
    };
    let attempts = 0;
    const tts: TTSProvider = {
      async *synthesize() {
        if (++attempts === 1) throw new Error("mock TTS failed");
        yield audioOutput([1]);
      }
    };
    const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const config = {
      logger: captureLogger(entries),
      ttsSegmentMinLength: scenario === "late" ? 100 : 1,
      ttsSegmentMaxLength: 240
    };
    await withGateway(defaultProviders({ llm, tts }), config, async (client) => {
      const requestId = "legacy";
      const interrupted = scenario === "interrupt";
      client.send({ type: WS_EVENTS.USER_TEXT, requestId, text: "hello" });
      await waitUntil(() => entries.some((entry) => entry.event === "tts.failed"));
      if (interrupted) {
        client.send({ type: WS_EVENTS.INTERRUPT, requestId, reason: "stop" });
      } else {
        release();
      }
      await client.waitFor(isDone(requestId, interrupted ? "interrupted" : "stop"));
      await client.waitFor((m) => m.type === WS_EVENTS.TTS_END && m.requestId === requestId);
      client.send({ type: WS_EVENTS.USER_TEXT, requestId: "next", text: "again" });
      await client.waitFor(
        (m) => m.type === WS_EVENTS.TTS_END && m.requestId === "next" && m.reason === "stop"
      );

      // The previous browser settles on either error and ignores subsequent deltas.
      let visible = "";
      for (const m of client.messages) {
        if (!("requestId" in m) || m.requestId !== requestId) continue;
        if (m.type === "error" || m.type === WS_EVENTS.TTS_END) break;
        if (m.type === WS_EVENTS.LLM_DELTA) visible += m.delta;
      }
      assert.deepEqual(
        calls[1].filter((m) => m.role === "assistant").map((m) => m.content),
        interrupted ? [] : [visible]
      );
      assert.equal(visible, interrupted ? "First. " : "First. Second.");
      assert.equal(attempts, 2);
      const terminal = typesFor(client.messages, requestId).filter(
        (type) => type === WS_EVENTS.LLM_DONE || type === "error" || type === WS_EVENTS.TTS_END
      );
      assert.deepEqual(terminal, [
        WS_EVENTS.LLM_DONE, ...(interrupted ? [] : ["error"]), WS_EVENTS.TTS_END
      ]);
      assert.ok(client.messages.some((m) =>
        m.type === WS_EVENTS.TTS_END && m.requestId === requestId &&
        m.reason === (interrupted ? "interrupted" : "error")
      ));
    });
  }
);

test.each(["continue", "interrupt"])(
  "an early speech failure leaves text available to %s",
  async (action) => {
    const calls: LLMMessage[][] = [];
    const spoken: string[] = [];
    let release!: () => void;
    const secondDelta = new Promise<void>((resolve) => { release = resolve; });
    const llm: LLMProvider = {
      async *streamText(messages, options) {
        calls.push([...messages]);
        if (calls.length > 1) {
          yield { delta: "Retry." };
          return;
        }
        yield { delta: "First. Queued. " };
        await Promise.race([secondDelta, waitForAbort(options?.signal)]);
        if (!options?.signal?.aborted) yield { delta: "Second." };
      }
    };
    const tts: TTSProvider = {
      async *synthesize({ text }) {
        spoken.push(text);
        if (spoken.length === 1) throw new Error("mock TTS failed");
        yield audioOutput([5]);
      }
    };

    const segments = { ttsSegmentMinLength: 1, ttsSegmentMaxLength: 8 };
    await withGateway(defaultProviders({ llm, tts }), segments, async (client) => {
      client.enableSpeechOnlyErrors();
      const requestId = "early";
      client.send({ type: WS_EVENTS.USER_TEXT, requestId, text: "hello" });
      await client.waitFor(
        (m) => m.type === WS_EVENTS.TTS_END && m.requestId === requestId && m.reason === "error"
      );
      if (action === "interrupt") {
        client.send({ type: WS_EVENTS.INTERRUPT, requestId, reason: "stop" });
      } else {
        release();
      }
      await client.waitFor(isDone(requestId, action === "interrupt" ? "interrupted" : "stop"));

      client.send({ type: WS_EVENTS.USER_TEXT, requestId: "next", text: "again" });
      await client.waitFor(
        (m) => m.type === WS_EVENTS.TTS_END && m.requestId === "next" && m.reason === "stop"
      );
      assert.deepEqual(spoken, ["First.", "Retry."]);
      assert.deepEqual(typesFor(client.messages, requestId), [
        WS_EVENTS.LLM_DELTA, WS_EVENTS.TTS_START, WS_EVENTS.TTS_END,
        ...(action === "continue" ? [WS_EVENTS.LLM_DELTA] : []),
        WS_EVENTS.LLM_DONE
      ]);
      assert.deepEqual(
        calls[1].filter((m) => m.role === "assistant").map((m) => m.content),
        action === "continue" ? ["First. Queued. Second."] : []
      );
    });
  }
);

test("a late speech failure ends only speech and the next turn can play", async () => {
  let calls = 0;
  const tts: TTSProvider = {
    async *synthesize() {
      calls += 1;
      if (calls === 1) throw new Error("mock TTS failed");
      yield audioOutput([5]);
    }
  };

  await withGateway(defaultProviders({ tts }), {}, async (client) => {
    client.enableSpeechOnlyErrors();
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "tts-error",
      text: "fail"
    });
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END &&
        message.requestId === "tts-error" &&
        message.reason === "error"
    );
    client.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "tts-retry",
      text: "retry"
    });
    await client.waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END &&
        message.requestId === "tts-retry" &&
        message.reason === "stop"
    );
    assert.equal(calls, 2);
    assert.ok(client.messages.some(isDone("tts-error", "stop")));
    assert.deepEqual(typesFor(client.messages, "tts-error"), [
      WS_EVENTS.LLM_DELTA, WS_EVENTS.LLM_DONE, WS_EVENTS.TTS_START, WS_EVENTS.TTS_END
    ]);
  });
});

test("WebSocket close aborts unfinished LLM and STT provider calls", async () => {
  let llmAborted = false;
  let sttStarted = false;
  let sttAborted = false;
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      yield { delta: "started" };
      await waitForAbort(options?.signal);
      llmAborted = options?.signal?.aborted ?? false;
    }
  };
  const stt: STTProvider = {
    async transcribe(_input, options) {
      sttStarted = true;
      await waitForAbort(options?.signal);
      sttAborted = options?.signal?.aborted ?? false;
      throw new Error("aborted");
    }
  };

  const server = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    providers: defaultProviders({ llm, stt })
  });
  const llmClient = await TestClient.connect(server.port);
  const sttClient = await TestClient.connect(server.port);
  try {
    llmClient.send({
      type: WS_EVENTS.USER_TEXT,
      requestId: "disconnect-llm",
      text: "wait"
    });
    await llmClient.waitFor(
      (message) =>
        message.type === WS_EVENTS.LLM_DELTA &&
        message.requestId === "disconnect-llm"
    );
    sttClient.send(audioChunk("disconnect-stt", [1], 0, true, "ptt"));
    await waitUntil(() => sttStarted);

    await Promise.all([llmClient.close(), sttClient.close()]);
    await waitUntil(() => llmAborted && sttAborted);
  } finally {
    await llmClient.close();
    await sttClient.close();
    await server.close();
  }
});

type GatewayOverrides = Partial<GatewayProviders>;
type GatewayTestOptions = Omit<
  GatewayServerOptions,
  "providers" | "port" | "host"
>;

function defaultProviders(overrides: GatewayOverrides = {}): GatewayProviders {
  const llm: LLMProvider =
    overrides.llm ??
    ({
      async *streamText() {
        yield { delta: "mock reply" };
      }
    } satisfies LLMProvider);
  const stt: STTProvider =
    overrides.stt ??
    ({
      async transcribe() {
        return { text: "mock transcript" };
      }
    } satisfies STTProvider);
  return {
    llm,
    stt,
    ...(overrides.streamingStt === undefined
      ? {}
      : { streamingStt: overrides.streamingStt }),
    ...(overrides.tts === undefined ? {} : { tts: overrides.tts })
  };
}

async function withGateway(
  providers: GatewayProviders,
  options: GatewayTestOptions,
  run: (client: TestClient) => Promise<void>
): Promise<void> {
  const server = await createGatewayServer({
    ...options,
    host: "127.0.0.1",
    port: 0,
    providers
  });
  const client = await TestClient.connect(server.port);
  try {
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

class TestClient {
  readonly messages: ServerMessage[] = [];
  private readonly listeners = new Set<() => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      this.messages.push(JSON.parse(raw.toString()) as ServerMessage);
      for (const listener of this.listeners) listener();
    });
    socket.on("error", () => undefined);
  }

  static async connect(port: number): Promise<TestClient> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const client = new TestClient(socket);
    await once(socket, "open");
    await client.waitFor((message) => message.type === WS_EVENTS.SESSION_START);
    return client;
  }

  enableSpeechOnlyErrors(): void {
    assert.ok(this.messages.some((m) => m.type === WS_EVENTS.SESSION_START && m.speechOnlyErrors));
    this.send({ type: WS_EVENTS.SESSION_START, speechOnlyErrors: true });
  }

  send(value: unknown): void {
    this.sendRaw(JSON.stringify(value));
  }

  sendRaw(value: string): void {
    this.socket.send(value);
  }

  async waitFor(
    predicate: (message: ServerMessage) => boolean,
    timeoutMs = 2_000
  ): Promise<ServerMessage> {
    const existing = this.messages.find(predicate);
    if (existing) return existing;

    return await new Promise<ServerMessage>((resolve, reject) => {
      const timeout = realSetTimeout(() => {
        this.listeners.delete(check);
        reject(
          new Error(
            `Timed out waiting for message. Received: ${JSON.stringify(this.messages)}`
          )
        );
      }, timeoutMs);
      const check = (): void => {
        const message = this.messages.find(predicate);
        if (!message) return;
        realClearTimeout(timeout);
        this.listeners.delete(check);
        resolve(message);
      };
      this.listeners.add(check);
      check();
    });
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    if (this.socket.readyState === WebSocket.CLOSING) {
      await once(this.socket, "close");
      return;
    }
    this.socket.close();
    await once(this.socket, "close");
  }
}

function audioChunk(
  requestId: string,
  bytes: number[],
  sequence: number,
  isFinal: boolean,
  turnMode: "ptt" | "live",
  mimeType = "audio/webm"
): Record<string, unknown> {
  return {
    type: WS_EVENTS.AUDIO_CHUNK,
    requestId,
    chunk: Buffer.from(bytes).toString("base64"),
    mimeType,
    sequence,
    isFinal,
    turnMode
  };
}

class MockStreamingSTTSession implements StreamingSTTSession {
  readonly inputFormat = {
    encoding: "pcm_s16le" as const,
    sampleRateHz: 24000 as const,
    channels: 1 as const
  };
  readonly appended: number[][] = [];
  commits = 0;
  private readonly events: StreamingSTTEvent[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<StreamingSTTEvent>) => void
  > = [];
  private closed = false;

  constructor(
    private readonly partial: string,
    private readonly final: string,
    private readonly onCommit?: () => void
  ) {}

  appendAudio(audio: Uint8Array): void {
    this.appended.push([...audio]);
  }

  commit(): void {
    this.commits += 1;
    this.onCommit?.();
    if (this.partial) {
      this.push({
        type: "delta",
        itemId: "item-1",
        contentIndex: 0,
        delta: this.partial
      });
    }
    this.push({
      type: "completed",
      itemId: "item-1",
      contentIndex: 0,
      transcript: this.final
    });
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamingSTTEvent> {
    return {
      next: async () => {
        const event = this.events.shift();
        if (event) {
          return { value: event, done: false };
        }
        if (this.closed) {
          return { value: undefined, done: true };
        }
        return await new Promise<IteratorResult<StreamingSTTEvent>>((resolve) => {
          this.waiters.push(resolve);
        });
      }
    };
  }

  private push(event: StreamingSTTEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
      return;
    }
    this.events.push(event);
  }
}

class HangingStreamingSTTSession implements StreamingSTTSession {
  readonly inputFormat = {
    encoding: "pcm_s16le" as const,
    sampleRateHz: 24000 as const,
    channels: 1 as const
  };
  commits = 0;
  private closed = false;
  private readonly waiters: Array<
    (result: IteratorResult<StreamingSTTEvent>) => void
  > = [];

  appendAudio(): void {}

  commit(): void {
    this.commits += 1;
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamingSTTEvent> {
    return {
      next: async () => {
        if (this.closed) {
          return { value: undefined, done: true };
        }
        return await new Promise<IteratorResult<StreamingSTTEvent>>((resolve) => {
          this.waiters.push(resolve);
        });
      }
    };
  }
}

function audioOutput(bytes: number[]): {
  audio: Uint8Array;
  mimeType: string;
  format: string;
} {
  return {
    audio: Uint8Array.from(bytes),
    mimeType: "audio/mpeg",
    format: "mp3"
  };
}

function isDone(
  requestId: string,
  reason: "stop" | "interrupted" | "error"
): (message: ServerMessage) => boolean {
  return (message) =>
    message.type === WS_EVENTS.LLM_DONE &&
    message.requestId === requestId &&
    message.reason === reason;
}

function typesFor(messages: ServerMessage[], requestId: string): string[] {
  return messages
    .filter((message) => "requestId" in message && message.requestId === requestId)
    .map((message) => message.type);
}

function expectLog(
  entries: Array<{ event: string; fields: Record<string, unknown> }>,
  event: string,
  requestId: string,
  expected: Record<string, unknown>
): void {
  const entry = entries.find(
    (candidate) =>
      candidate.event === event && candidate.fields.requestId === requestId
  );
  assert.ok(entry, `missing ${event} log for ${requestId}`);
  assert.deepEqual(
    Object.fromEntries(Object.keys(expected).map((key) => [key, entry.fields[key]])),
    expected
  );
}

function captureLogger(
  entries: Array<{ event: string; fields: Record<string, unknown> }>
): GatewayLogger {
  const write = (event: string, fields: Record<string, unknown> = {}): void => {
    entries.push({ event, fields });
  };
  return { info: write, warn: write, error: write };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Echo a session message to observe all preceding frames without sleeping.
async function barrier(client: TestClient, sessionId = "barrier"): Promise<void> {
  client.send({ type: "session.start", sessionId });
  await client.waitFor((message) => message.type === "session.start" && message.sessionId === sessionId);
}

function liveStart(client: TestClient, requestId = "live"): void {
  client.send({ type: "vad.speech_start", requestId, turnMode: "live", startedAt: 0.5 });
}

function liveEnd(client: TestClient, requestId = "live"): void {
  client.send({ type: "vad.speech_end", requestId, reason: "silence", endedAt: 10.5 });
}

function pcm(sequence = 0, requestId = "live") {
  return audioChunk(requestId, [sequence, 0], sequence, false, "live", "audio/pcm;rate=24000");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

test("bad audio cannot reach STT, revive a turn or contaminate a retry", async () => {
  const inputs: number[][] = [];
  const stt: STTProvider = {
    async transcribe({ data }) {
      inputs.push([...data]);
      return { text: "ok" };
    }
  };
  await withGateway(defaultProviders({ stt }), { maxAudioTurnBytes: 3 }, async (client) => {
    for (const [index, bad] of [
      { sequence: -1 }, { sequence: 0 }, { sequence: 2 }, { chunk: "YW!!" },
      { chunk: "" }, { turnMode: "live" }, { mimeType: "audio/wav" }, { chunk: "AQID" }
    ].entries()) {
      const id = "bad-" + index;
      client.send(audioChunk(id, [1], 0, false, "ptt"));
      client.send({ ...audioChunk(id, [2], 1, false, "ptt"), ...bad });
      await client.waitFor(isDone(id, "error"));
      client.send(audioChunk(id, [3], 2, true, "ptt"));
    }
    client.send(audioChunk("empty", [], 0, true, "ptt"));
    await client.waitFor(isDone("empty", "error"));
    client.send(audioChunk("no-start", [1], 0, false, "live"));
    liveEnd(client, "no-start");
    client.send(audioChunk("good", [3, 2, 1], 0, true, "ptt"));
    await client.waitFor(isDone("good", "stop"));
    assert.deepEqual(inputs, [[3, 2, 1]]);
  });
});

test("a new request supersedes pending STT even if the provider ignores abort", async () => {
  const transcript = deferred<{ text: string }>();
  const signals: AbortSignal[] = [];
  const providers = defaultProviders({
    stt: {
      transcribe(_input, options) {
        signals.push(options!.signal!);
        return transcript.promise;
      }
    }
  });
  await withGateway(providers, {}, async (client) => {
    client.send(audioChunk("first", [1], 0, true, "ptt"));
    client.send(audioChunk("first", [2], 1, true, "ptt"));
    client.send(audioChunk("second", [3], 0, true, "ptt"));
    client.send({ type: "user.text", requestId: "typed", text: "new" });
    await client.waitFor(isDone("typed", "stop"));
    assert.deepEqual(signals.map((signal) => signal.aborted), [true, true]);
    transcript.resolve({ text: "late" });
    await barrier(client);
    assert.equal(client.messages.some((m) => m.type === "transcript.final"), false);
    for (const id of ["first", "second"]) {
      assert.equal(client.messages.filter(isDone(id, "interrupted")).length, 1);
    }
  });
});

test("invalid first audio is scoped, but late frames cannot cancel accepted audio or its reply", async () => {
  const transcript = deferred<{ text: string }>();
  const transcribe = vi.fn(() => transcript.promise);
  const llm: LLMProvider = {
    async *streamText(_messages, options) {
      yield { delta: "started" };
      await waitForAbort(options?.signal);
    }
  };
  await withGateway(defaultProviders({ llm, stt: { transcribe } }), {}, async (client) => {
    client.send({ ...audioChunk("bad", [1], 0, true, "ptt"), chunk: "!" });
    const error = await client.waitFor((m) => m.type === "error");
    assert.ok(error.type === "error" && error.requestId === "bad");
    liveStart(client);
    client.send({ ...pcm(), isFinal: true });
    client.send({ ...pcm(1), chunk: "!" });
    liveEnd(client);
    client.send(pcm(1));
    await barrier(client);
    assert.equal(transcribe.mock.calls.length, 1);
    transcript.resolve({ text: "accepted" });
    await client.waitFor((m) => m.type === "llm.delta");
    client.send(pcm());
    await barrier(client, "reply");
    assert.deepEqual(typesFor(client.messages, "live"), ["transcript.final", "llm.delta"]);
    client.send({ type: "interrupt" });
    await client.waitFor(isDone("live", "interrupted"));
  });
});

test("interrupt without an ID cancels audio, stale interrupts and chunks leave the new turn intact", async () => {
  const inputs: number[][] = [];
  const stt: STTProvider = {
    async transcribe({ data }) {
      inputs.push([...data]);
      return { text: "ok" };
    }
  };
  await withGateway(defaultProviders({ stt }), {}, async (client) => {
    client.send(audioChunk("old", [1], 0, false, "ptt"));
    client.send({ type: "interrupt" });
    client.send(audioChunk("old", [2], 1, true, "ptt"));
    client.send(audioChunk("now", [3], 0, false, "ptt"));
    client.send({ type: "interrupt", requestId: "old" });
    client.send(audioChunk("old", [9], 2, true, "ptt"));
    client.send(audioChunk("now", [4], 1, true, "ptt"));
    await client.waitFor(isDone("now", "stop"));
    assert.deepEqual(inputs, [[3, 4]]);
  });
});

test("a late realtime session logs a failed close after cancellation", async () => {
  const ready = deferred<StreamingSTTSession>();
  const session = new HangingStreamingSTTSession();
  const error = new Error("close failed");
  const close = vi.spyOn(session, "close").mockImplementation(() => { throw error; });
  const warn = vi.fn();
  const logger = { info: vi.fn(), warn, error: vi.fn() };
  const providers = defaultProviders({ streamingStt: { createSession: () => ready.promise } });
  await withGateway(providers, { logger }, async (client) => {
    liveStart(client);
    client.send({ type: "interrupt", requestId: "live" });
    await barrier(client);
    ready.resolve(session);
    await barrier(client, "late-close");
    assert.deepEqual(close.mock.calls, [[1000, "turn no longer active"]]);
    assert.deepEqual(warn.mock.calls, [["stt.close_failed", { error }]]);
    assert.ok(!client.messages.some((message) => message.type === "error"));
  });
});

test("a delayed realtime connection replays frames in order and commits just once", async () => {
  const ready = deferred<StreamingSTTSession>();
  const session = new MockStreamingSTTSession("partial", "done");
  const close = vi.spyOn(session, "close");
  const providers = defaultProviders({ streamingStt: { createSession: () => ready.promise } });
  await withGateway(providers, {}, async (client) => {
    liveStart(client);
    client.send(pcm());
    client.send(pcm(1));
    liveEnd(client);
    liveEnd(client);
    client.send(pcm(2));
    await barrier(client);
    ready.resolve(session);
    await client.waitFor(isDone("live", "stop"));
    assert.deepEqual(session.appended, [[0, 0], [1, 0]]);
    assert.equal(session.commits, 1);
    assert.equal(close.mock.calls.length, 1);
    assert.equal(client.messages.filter((m) => m.type === "transcript.final").length, 1);
  });
});

test.each(["connecting", "committed"])("realtime deadline while %s aborts and falls back once", async (phase) => {
  const ready = deferred<StreamingSTTSession>();
  const session = new HangingStreamingSTTSession();
  const close = vi.spyOn(session, "close");
  let signal: AbortSignal | undefined;
  const batch = vi.fn(async () => ({ text: "recovered" }));
  const providers = defaultProviders({
    streamingStt: {
      async createSession(options) {
        signal = options?.signal;
        return phase === "connecting" ? ready.promise : session;
      }
    },
    stt: { transcribe: batch }
  });
  await withGateway(providers, { streamingSttFinalTimeoutMs: 500 }, async (client) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      liveStart(client);
      client.send(pcm());
      liveEnd(client);
      await barrier(client);
      assert.equal(session.commits, phase === "connecting" ? 0 : 1);
      await vi.advanceTimersByTimeAsync(500);
      await client.waitFor(isDone("live", "stop"));
      assert.equal(signal?.aborted, true);
      ready.resolve(session);
      await barrier(client, "late-connect");
      assert.equal(close.mock.calls.length, 1);
      assert.equal(batch.mock.calls.length, 1);
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

test.each([
  ["append", "append"], ["commit", "commit"], ["end", "stream"],
  ["error", "stream"], ["throw", "stream"], ["sync-create", "connect"],
  ["late-append", "append"], ["late-commit", "commit"]
])(
  "realtime failure during %s releases the session and uses one batch fallback", async (phase, reason) => {
    const session = new HangingStreamingSTTSession();
    const ready = deferred<StreamingSTTSession>();
    const delayed = phase.startsWith("late-");
    if (!delayed) ready.resolve(session);
    const warn = vi.fn();
    const fail = () => { throw new Error("private provider detail"); };
    if (phase.endsWith("append")) session.appendAudio = fail;
    if (phase.endsWith("commit")) session.commit = fail;
    if (["end", "error", "throw"].includes(phase)) {
      session[Symbol.asyncIterator] = async function* () {
        if (phase === "throw") fail();
        if (phase === "error") yield { type: "error", message: "private transcript" } as const;
      };
    }
    const close = vi.spyOn(session, "close");
    const batch = vi.fn(async () => ({ text: "recovered" }));
    await withGateway(defaultProviders({
      streamingStt: { createSession: phase === "sync-create" ? fail : () => ready.promise },
      stt: { transcribe: batch }
    }), {
      createId: () => "session", logger: { info: vi.fn(), warn, error: vi.fn() }
    }, async (client) => {
      liveStart(client);
      client.send(pcm());
      liveEnd(client);
      if (delayed) {
        await barrier(client, "delayed");
        ready.resolve(session);
      }
      await client.waitFor(isDone("live", "stop"));
      assert.equal(batch.mock.calls.length, 1);
      assert.equal(close.mock.calls.length, phase === "sync-create" ? 0 : 1);
      assert.deepEqual(warn.mock.calls, [["stt.realtime_fallback", {
        sessionId: delayed ? "delayed" : "session", requestId: "live", reason
      }]]);
    });
  }
);

test.each(["connecting", "recording", "committed"])(
  "disconnect while realtime STT is %s closes even an abort-ignoring session", async (phase) => {
    const ready = deferred<StreamingSTTSession>();
    const session = new HangingStreamingSTTSession();
    const close = vi.spyOn(session, "close");
    const batch = vi.fn(async () => ({ text: "unexpected" }));
    let signal: AbortSignal | undefined;
    await withGateway(defaultProviders({
      streamingStt: {
        async createSession(options) {
          signal = options?.signal;
          return phase === "connecting" ? ready.promise : session;
        }
      },
      stt: { transcribe: batch }
    }), {}, async (client) => {
      liveStart(client);
      client.send(pcm());
      if (phase !== "recording") liveEnd(client);
      await barrier(client);
      await client.close();
      await waitUntil(() => Boolean(signal?.aborted));
      ready.resolve(session);
      await waitUntil(() => close.mock.calls.length > 0);
      assert.equal(close.mock.calls.length, 1);
      assert.equal(session.commits, phase === "committed" ? 1 : 0);
      assert.equal(batch.mock.calls.length, 0);
    });
  }
);

test("final STT aborts in-flight batch partial and drops its late result", async () => {
  let now = 0;
  const late = deferred<{ text: string }>();
  const signals: AbortSignal[] = [];
  const stt: STTProvider = {
    async transcribe(_input, options) {
      signals.push(options!.signal!);
      return signals.length === 1 ? late.promise : { text: "final" };
    }
  };
  await withGateway(defaultProviders({ stt }), { now: () => now }, async (client) => {
    liveStart(client);
    await barrier(client);
    now = 3000;
    client.send(pcm());
    liveEnd(client);
    await client.waitFor(isDone("live", "stop"));
    assert.equal(signals[0].aborted, true);
    late.resolve({ text: "late" });
    await barrier(client, "late");
    assert.equal(client.messages.some((m) => m.type === "transcript.partial"), false);
  });
});

test.each(["disconnect", "llm-error", "interrupt"])(
  "%s aborts in-flight TTS and suppresses late audio and duplicate finishes", async (mode) => {
    const started = deferred<void>();
    const aborted = deferred<void>();
    const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const providers = defaultProviders({
      llm: {
        async *streamText(_messages, options) {
          yield { delta: "Hello." };
          await started.promise;
          if (mode === "llm-error") throw new Error("Bearer private");
          await waitForAbort(options?.signal);
          throw new Error("late LLM error");
        }
      },
      tts: {
        async *synthesize(_input, options) {
          started.resolve();
          await waitForAbort(options?.signal);
          aborted.resolve();
          yield audioOutput([1]);
        }
      }
    });
    await withGateway(providers, {
      ttsSegmentMinLength: 1, logger: captureLogger(entries)
    }, async (client) => {
      client.send({ type: "user.text", requestId: "run", text: "hi" });
      await started.promise;
      if (mode === "disconnect") await client.close();
      else {
        if (mode === "interrupt") client.send({ type: "interrupt" });
        await client.waitFor((m) => m.type === "tts.end" && m.reason === (mode === "interrupt" ? "interrupted" : "error"));
        await barrier(client);
      }
      await aborted.promise;
      assert.equal(client.messages.some((m) => m.type === "tts.chunk"), false);
      assert.doesNotMatch(JSON.stringify(client.messages), /private/);
      assert.equal(entries.filter(({ event }) => event === "request.finished").length, 1);
    });
  }
);

test("history retains bounded complete pairs, excludes failed and empty turns, and preserves snapshots", async () => {
  const calls: LLMMessage[][] = [];
  const llm: LLMProvider = {
    async *streamText(messages, options) {
      calls.push(messages);
      const input = messages.at(-1)?.content;
      if (input === "fail") throw new Error("failed");
      if (input === "empty") return;
      if (input === "cancel") {
        yield { delta: "partial" };
        await waitForAbort(options?.signal);
        return;
      }
      yield { delta: "answer" };
    }
  };
  await withGateway(defaultProviders({ llm }), {}, async (client) => {
    for (const text of ["fail", "empty", "cancel", ...Array.from({ length: 34 }, (_, i) => String(i))]) {
      client.send({ type: "user.text", requestId: text, text });
      if (text === "cancel") {
        await client.waitFor((m) => m.type === "llm.delta");
        client.send({ type: "interrupt" });
      }
      await client.waitFor((m) => m.type === "llm.done" && m.requestId === text);
    }
    assert.deepEqual(calls[3].map((m) => m.role), ["system", "user"]);
    const last = calls.at(-1)!;
    assert.equal(last.length, 66);
    assert.equal(last[0].role, "system");
    assert.equal(last[1].content, "1");
    assert.equal(last.at(-1)?.content, "33");
  });
});

test("health, origin allowlist, bind failure and concurrent shutdown with active clients", async () => {
  const options = {
    host: "127.0.0.1", providers: defaultProviders(),
    allowedOrigins: ["https://allowed.test"], healthDetails: { connections: -1, status: "wrong" }
  };
  const server = await createGatewayServer(options);
  const url = `127.0.0.1:${server.port}`;
  const allowed = new WebSocket(`ws://${url}`, { origin: options.allowedOrigins[0] });
  try {
    await once(allowed, "open");
    const rejected = new WebSocket(`ws://${url}`, { origin: "https://other.test" });
    await assert.rejects(once(rejected, "open"), /403/);
    await TestClient.connect(server.port);
    const response = await fetch(`http://${url}/health`);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.connections, 2);
    assert.equal(body.status, "ok");
    assert.equal((await fetch(`http://${url}/missing`)).status, 404);
    assert.equal((await fetch(`http://${url}/healthz`, { method: "POST" })).status, 404);
    await assert.rejects(createGatewayServer({ ...options, port: server.port }), /EADDRINUSE/);
  } finally {
    await Promise.all([server.close(), server.close()]);
    await server.close();
  }
  assert.equal(server.webSocketServer.clients.size, 0);
  assert.equal(server.httpServer.listening, false);
});

test("rejects invalid timeouts, limits and TTS metadata before binding", async () => {
  for (const options of [
    { maxAudioTurnBytes: 0 }, { streamingSttFinalTimeoutMs: Infinity },
    { streamingSttFinalTimeoutMs: 2 ** 31 }, { ttsSegmentMinLength: 1.5 },
    { ttsSegmentMaxLength: NaN }, { maxAudioTurnBytes: 30 * 1024 * 1024 },
    { ttsFormat: " " }, { ttsVoice: "" },
    { ttsFormat: "x".repeat(257) }, { ttsVoice: "x".repeat(257) }
  ]) {
    await assert.rejects(createGatewayServer({ providers: defaultProviders(), ...options }), /must|limit/);
  }
});

test("replayed sequence zero cannot restart completed or superseded audio turns", async () => {
  const transcribe = vi.fn(async () => ({ text: "ok" }));
  await withGateway(defaultProviders({ stt: { transcribe } }), {}, async (client) => {
    const first = audioChunk("done", [7], 0, true, "ptt");
    client.send(first);
    await client.waitFor(isDone("done", "stop"));
    client.send(first);
    client.send(audioChunk("old", [1], 0, false, "ptt"));
    client.send(audioChunk("new", [1], 0, false, "ptt"));
    client.send(audioChunk("old", [2], 0, true, "ptt"));
    client.send(audioChunk("new", [2], 1, true, "ptt"));
    await client.waitFor(isDone("new", "stop"));
    assert.equal(transcribe.mock.calls.length, 2);
  });
});

test("a stalled LLM remains interruptible after empty TTS output and drops late text", async () => {
  const release = deferred<void>();
  let signal: AbortSignal | undefined;
  await withGateway(defaultProviders({
    llm: {
      async *streamText(_messages, options) {
        signal = options?.signal;
        yield { delta: "Ready." };
        await release.promise;
        yield { delta: "too late" };
      }
    },
    tts: { async *synthesize() { yield audioOutput([]); } }
  }), { ttsSegmentMinLength: 1 }, async (client) => {
    client.enableSpeechOnlyErrors();
    try {
      client.send({ type: "user.text", requestId: "r", text: "hello" });
      await client.waitFor((m) => m.type === "tts.end" && m.reason === "error");
      assert.equal(signal?.aborted, false);
      client.send({ type: "interrupt", requestId: "r" });
      await client.waitFor(isDone("r", "interrupted"));
      assert.equal(signal?.aborted, true);
    } finally {
      release.resolve();
    }
    await barrier(client);
    assert.deepEqual(typesFor(client.messages, "r"), [
      WS_EVENTS.LLM_DELTA, WS_EVENTS.TTS_START, WS_EVENTS.TTS_END, WS_EVENTS.LLM_DONE
    ]);
  });
});

test("invalid TTS metadata ends playback without leaving a missing chunk sequence", async () => {
  const tts: TTSProvider = {
    async *synthesize() { yield { ...audioOutput([1]), mimeType: " ".repeat(257) }; }
  };
  await withGateway(defaultProviders({ tts }), {}, async (client) => {
    client.send({ type: "user.text", requestId: "tts", text: "hi" });
    const end = await client.waitFor((m) => m.type === "tts.end");
    assert.ok(end.type === "tts.end" && end.reason === "error");
    assert.ok(client.messages.every((m) => m.type !== "tts.chunk" && parseServerMessage(m).success));
  });
});

test("batch PCM accepts trailing whitespace and writes the specified sample rate to WAV", async () => {
  const rates: number[] = [];
  const stt: STTProvider = {
    async transcribe({ data }) {
      rates.push(Buffer.from(data).readUInt32LE(24));
      return { text: "ok" };
    }
  };
  await withGateway(defaultProviders({ stt }), {}, async (client) => {
    for (const mimeType of ["audio/pcm; rate=16000 ; channels=1", "audio/pcm;rate=32000 "]) {
      client.send(audioChunk(mimeType, [0, 0], 0, true, "ptt", mimeType));
      await client.waitFor(isDone(mimeType, "stop"));
    }
    assert.deepEqual(rates, [16000, 32000]);
  });
});

test("PCM rate errors and odd bytes reject before batch STT", async () => {
  const transcribe = vi.fn(async () => ({ text: "unexpected" }));
  await withGateway(defaultProviders({ stt: { transcribe } }), {}, async (client) => {
    for (const rate of ["24000.5", "0", "abc", "4294967296", "24000"]) {
      client.send(audioChunk(rate, rate === "24000" ? [0] : [0, 0], 0, true, "ptt", "audio/pcm;rate=" + rate));
      await client.waitFor(isDone(rate, "error"));
    }
    assert.equal(transcribe.mock.calls.length, 0);
  });
});

// Simulate the full wire buffer without allocating a 25 MiB audio fixture.
const maxBufferedBytes = 4 * Math.ceil(MAX_AUDIO_BYTES / 3) + 4096;

test.each(["transcript", "text", "ptt", "live", "tts"])(
  "a failed write before %s provider work prevents starting that work", async (stage) => {
    const streamText = vi.fn(async function* () { yield { delta: "ok" }; });
    const transcribe = vi.fn(async () => ({ text: "accepted" }));
    const createSession = vi.fn(async () => new HangingStreamingSTTSession());
    const synthesize = vi.fn(async function* () { yield audioOutput([1]); });
    const server = await createGatewayServer({
      host: "127.0.0.1",
      providers: {
        llm: { streamText }, stt: { transcribe },
        streamingStt: { createSession }, tts: { synthesize }
      }
    });
    try {
      const client = await TestClient.connect(server.port);
      const socket = [...server.webSocketServer.clients][0];
      if (stage !== "transcript" && stage !== "tts") {
        client.send(audioChunk("prior", [1], 0, false, "ptt"));
        await barrier(client);
      }
      const closed = once(socket, "close");
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        if (stage !== "tts" || JSON.parse(String(data)).type === "tts.start") {
          throw new Error("write failed");
        }
        send(data);
      };
      if (stage === "live") liveStart(client);
      else if (stage === "text" || stage === "tts") {
        client.send({ type: "user.text", requestId: "next", text: "hi" });
      } else client.send(audioChunk("next", [2], 0, true, "ptt"));
      await closed;
      assert.equal(transcribe.mock.calls.length, stage === "transcript" ? 1 : 0);
      assert.equal(streamText.mock.calls.length, stage === "tts" ? 1 : 0);
      assert.equal(createSession.mock.calls.length, 0);
      assert.equal(synthesize.mock.calls.length, 0);
    } finally {
      await server.close();
    }
  }
);

test("a buffered maximum-size base64 frame leaves the socket open for tts.end", async () => {
  const tts: TTSProvider = {
    async *synthesize() { yield audioOutput([1, 2]); }
  };
  const server = await createGatewayServer({ host: "127.0.0.1", providers: defaultProviders({ tts }) });
  try {
    const client = await TestClient.connect(server.port);
    const socket = [...server.webSocketServer.clients][0];
    Object.defineProperty(socket, "bufferedAmount", { value: maxBufferedBytes });
    client.send({ type: "user.text", requestId: "r", text: "hi" });
    await client.waitFor((m) => m.type === "tts.end" && m.reason === "stop");
    assert.deepEqual(typesFor(client.messages, "r").slice(-2), ["tts.chunk", "tts.end"]);
    await client.close();
  } finally {
    await server.close();
  }
});

test("outbound backpressure closes the connection and aborts the active request", async () => {
  let signal: AbortSignal | undefined;
  const server = await createGatewayServer({
    host: "127.0.0.1",
    providers: defaultProviders({
      llm: {
        async *streamText(_messages, options) {
          signal = options?.signal;
          yield { delta: "first" };
        }
      }
    })
  });
  try {
    const client = await TestClient.connect(server.port);
    const socket = [...server.webSocketServer.clients][0];
    Object.defineProperty(socket, "bufferedAmount", { value: maxBufferedBytes + 1 });
    const closed = once(socket, "close");
    client.send({ type: "user.text", requestId: "r", text: "hi" });
    await closed;
    assert.equal(signal?.aborted, true);
    assert.equal(server.webSocketServer.clients.size, 0);
  } finally {
    await server.close();
  }
});

test("history evicts whole pairs at the character budget", async () => {
  const calls: LLMMessage[][] = [];
  await withGateway(defaultProviders({
    llm: {
      async *streamText(messages) {
        calls.push(messages);
        yield { delta: "reply" };
      }
    }
  }), {}, async (client) => {
    for (const requestId of ["a", "b", "c"]) {
      client.send({ type: "user.text", requestId, text: requestId.repeat(65536) });
      await client.waitFor(isDone(requestId, "stop"));
    }
    assert.deepEqual(calls[2].map((m) => m.role), ["system", "user", "assistant", "user"]);
    assert.equal(calls[2][1].content[0], "b");
  });
});

test("a failed close cannot strand a live turn or start a second fallback", async () => {
  const session = new MockStreamingSTTSession("", "complete");
  session.close = () => { throw new Error("socket already closed"); };
  const transcribe = vi.fn(async () => ({ text: "unexpected" }));
  await withGateway(defaultProviders({
    streamingStt: { createSession: async () => session },
    stt: { transcribe }
  }), {}, async (client) => {
    liveStart(client);
    client.send(pcm());
    liveEnd(client);
    await client.waitFor(isDone("live", "stop"));
    assert.equal(transcribe.mock.calls.length, 0);
  });
});
