import assert from "node:assert/strict";
import { once } from "node:events";
import { WS_EVENTS, type ServerMessage } from "@open-gpt-live/protocol";
import { test } from "vitest";
import { WebSocket } from "ws";
import { demoProviders } from "./demo-providers.js";
import { createGatewayServer } from "./gateway.js";

test("demo returns a fixed transcript, streamed response and WAV without echoing input", async () => {
  const { stt, llm, tts } = demoProviders;
  const input = { data: new Uint8Array([1, 2]), mimeType: "audio/webm" };
  assert.deepEqual(await stt.transcribe(input), { text: "[Demo] Audio received." });
  await assert.rejects(stt.transcribe({ ...input, data: new Uint8Array() }), /No demo audio/);
  const messages = [{ role: "user", content: "private" }] as const;
  const chunks = [];
  for await (const { delta } of llm.streamText([...messages])) chunks.push(delta);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), "Demo reply from your local gateway — listen for a chime.");
  assert.ok(tts);
  const tones = [];
  for await (const chunk of tts.synthesize({ text: "private" })) {
    assert.equal(chunk.mimeType, "audio/wav");
    const wav = Buffer.from(chunk.audio);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(wav.readUInt32LE(40), wav.byteLength - 44);
    tones.push(wav);
  }
  assert.equal(tones.length, 1);
});

test("demo cancels pending text immediately", async () => {
  const controller = new AbortController();
  const stream = demoProviders.llm.streamText([], { signal: controller.signal });
  const next = stream[Symbol.asyncIterator]().next();
  controller.abort();
  await assert.rejects(next, { name: "AbortError" });
});

test("demo gateway completes loopback health, text, push-to-talk, and live PCM turns", async () => {
  const gateway = await createGatewayServer({
    host: "127.0.0.1",
    port: 0,
    providers: demoProviders,
    ttsFormat: "wav",
    healthDetails: { demo: true }
  });
  const messages: ServerMessage[] = [];
  const listeners = new Set<() => void>();
  let socket: WebSocket | undefined;

  const waitFor = (predicate: (message: ServerMessage) => boolean): Promise<ServerMessage> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out waiting for demo gateway message. Got: ${JSON.stringify(messages)}`));
      }, 3_000);
      const check = () => {
        const match = messages.find(predicate);
        if (!match) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve(match);
      };
      listeners.add(check);
    });
  };

  try {
    const healthResponse = await fetch(`http://127.0.0.1:${gateway.port}/healthz`);
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as Record<string, unknown>;
    assert.equal(health.status, "ok");
    assert.equal(health.service, "open-gpt-live-gateway");
    assert.equal(health.demo, true);
    assert.equal(typeof health.uptimeSeconds, "number");

    socket = new WebSocket(`ws://127.0.0.1:${gateway.port}`);
    socket.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString()) as ServerMessage);
      for (const listener of listeners) listener();
    });
    await once(socket, "open");
    await waitFor((message) => message.type === WS_EVENTS.SESSION_START);

    socket.send(
      JSON.stringify({
        type: WS_EVENTS.USER_TEXT,
        requestId: "demo-text",
        text: "hello demo"
      })
    );
    await waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END && message.requestId === "demo-text"
    );

    socket.send(
      JSON.stringify({
        type: WS_EVENTS.AUDIO_CHUNK,
        requestId: "demo-ptt",
        chunk: Buffer.from([1, 2, 3, 4]).toString("base64"),
        mimeType: "audio/webm;codecs=opus",
        sequence: 0,
        turnMode: "ptt",
        isFinal: true
      })
    );
    const pttTranscript = await waitFor(
      (message) =>
        message.type === WS_EVENTS.TRANSCRIPT_FINAL &&
        message.requestId === "demo-ptt"
    );
    assert.equal(
      pttTranscript.type === WS_EVENTS.TRANSCRIPT_FINAL ? pttTranscript.text : "",
      "[Demo] Audio received."
    );
    await waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END && message.requestId === "demo-ptt"
    );

    socket.send(
      JSON.stringify({
        type: WS_EVENTS.VAD_SPEECH_START,
        requestId: "demo-live",
        turnMode: "live",
        startedAt: 100
      })
    );
    socket.send(
      JSON.stringify({
        type: WS_EVENTS.AUDIO_CHUNK,
        requestId: "demo-live",
        chunk: Buffer.alloc(960).toString("base64"),
        mimeType: "audio/pcm;rate=24000",
        sequence: 0,
        turnMode: "live",
        isFinal: false
      })
    );
    socket.send(
      JSON.stringify({
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: "demo-live",
        endedAt: 500,
        reason: "silence"
      })
    );
    const liveTranscript = await waitFor(
      (message) =>
        message.type === WS_EVENTS.TRANSCRIPT_FINAL &&
        message.requestId === "demo-live"
    );
    assert.equal(
      liveTranscript.type === WS_EVENTS.TRANSCRIPT_FINAL ? liveTranscript.text : "",
      "[Demo] Audio received."
    );
    const wavChunk = await waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_CHUNK && message.requestId === "demo-live"
    );
    assert.equal(
      wavChunk.type === WS_EVENTS.TTS_CHUNK ? wavChunk.mimeType : "",
      "audio/wav"
    );
    await waitFor(
      (message) =>
        message.type === WS_EVENTS.TTS_END && message.requestId === "demo-live"
    );
  } finally {
    socket?.close();
    await gateway.close();
  }
});
