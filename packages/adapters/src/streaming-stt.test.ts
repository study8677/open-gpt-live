import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { afterEach, test, vi } from "vitest";

import {
  OpenAIRealtimeSTTProvider,
  type StreamingSTTWebSocket
} from "./streaming-stt";

type FakeSocketEvent = "open" | "message" | "error" | "close";

class FakeSocket implements StreamingSTTWebSocket {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<FakeSocketEvent, Array<(...args: unknown[]) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: unknown) => void): this;
  on(event: "error", listener: (error: unknown) => void): this;
  on(
    event: "close",
    listener: (code: number, reason: unknown) => void
  ): this;
  on(
    event: FakeSocketEvent,
    listener:
      | (() => void)
      | ((data: unknown) => void)
      | ((code: number, reason: unknown) => void)
  ): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener as (...args: unknown[]) => void);
    this.listeners.set(event, listeners);
    return this;
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  message(event: object): void {
    this.emit("message", JSON.stringify(event));
  }

  off(event: FakeSocketEvent, listener: (...args: never[]) => void): this {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((entry) => entry !== listener));
    return this;
  }

  get listenerCount(): number {
    return [...this.listeners.values()].flat().length;
  }

  emit(event: FakeSocketEvent, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(...args);
    }
  }
}

test("opens an OpenAI transcription session and maps transcript events", async () => {
  const socket = new FakeSocket();
  let requestedUrl = "";
  let requestedHeaders: Record<string, string> = {};
  const provider = new OpenAIRealtimeSTTProvider({
    apiKey: "test-key",
    language: "en",
    delay: "low",
    webSocketFactory: (url, options) => {
      requestedUrl = url;
      requestedHeaders = options.headers;
      return socket;
    }
  });

  const pendingSession = provider.createSession({ language: "zh" });
  socket.open();
  const session = await pendingSession;

  assert.equal(
    requestedUrl,
    "wss://api.openai.com/v1/realtime?model=gpt-realtime-whisper"
  );
  assert.deepEqual(requestedHeaders, { Authorization: "Bearer test-key" });
  assert.deepEqual(JSON.parse(socket.sent[0] ?? "{}"), {
    type: "session.update",
    session: {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          transcription: {
            model: "gpt-realtime-whisper",
            language: "zh",
            delay: "low"
          },
          turn_detection: null
        }
      }
    }
  });

  session.appendAudio(Uint8Array.from([0, 1, 2, 255]));
  session.commit();
  assert.deepEqual(JSON.parse(socket.sent[1] ?? "{}"), {
    type: "input_audio_buffer.append",
    audio: "AAEC/w=="
  });
  assert.deepEqual(JSON.parse(socket.sent[2] ?? "{}"), {
    type: "input_audio_buffer.commit"
  });

  const iterator = session[Symbol.asyncIterator]();
  socket.message({
    type: "conversation.item.input_audio_transcription.delta",
    event_id: "event-1",
    item_id: "item-1",
    content_index: 0,
    delta: "你好"
  });
  socket.message({
    type: "conversation.item.input_audio_transcription.completed",
    event_id: "event-2",
    item_id: "item-1",
    content_index: 0,
    transcript: "你好。"
  });
  socket.message({
    type: "error",
    event_id: "event-3",
    error: { code: "bad_audio", message: "Audio was invalid" }
  });

  assert.deepEqual(await iterator.next(), {
    done: false,
    value: {
      type: "delta",
      itemId: "item-1",
      contentIndex: 0,
      delta: "你好",
      providerEventId: "event-1"
    }
  });
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: {
      type: "completed",
      itemId: "item-1",
      contentIndex: 0,
      transcript: "你好。",
      providerEventId: "event-2"
    }
  });
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: {
      type: "error",
      code: "bad_audio",
      message: "Audio was invalid",
      providerEventId: "event-3"
    }
  });

  session.close();
  assert.equal((await iterator.next()).done, true);
  assert.deepEqual(socket.closeCalls, [
    { code: 1000, reason: "client closed" }
  ]);
});

test("rejects an empty commit without sending it", async () => {
  const socket = new FakeSocket();
  const provider = new OpenAIRealtimeSTTProvider({
    apiKey: "test-key",
    webSocketFactory: () => socket
  });

  const pendingSession = provider.createSession();
  socket.open();
  const session = await pendingSession;

  assert.throws(() => session.commit(), /empty realtime STT audio buffer/);
  assert.equal(socket.sent.length, 1);
  session.close();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function connect(socket: FakeSocket, signal?: AbortSignal) {
  return new OpenAIRealtimeSTTProvider({
    apiKey: "key",
    webSocketFactory: () => socket
  }).createSession({ signal });
}

async function opened(signal?: AbortSignal) {
  const socket = new FakeSocket();
  socket.readyState = 1;
  const session = await connect(socket, signal);
  return { session, socket };
}

const eventType = "conversation.item.input_audio_transcription.";
const delta = { type: eventType + "delta", item_id: "a", content_index: 0, delta: "你" };
const final = { ...delta, type: eventType + "completed", transcript: "你好" };

test("credentials and pre-abort are checked before socket creation", async () => {
  vi.stubEnv("STT_API_KEY", " ");
  vi.stubEnv("OPENAI_API_KEY", "");
  const webSocketFactory = vi.fn(() => new FakeSocket());
  await assert.rejects(new OpenAIRealtimeSTTProvider({ webSocketFactory }).createSession(), /API_KEY/);
  const provider = new OpenAIRealtimeSTTProvider({ apiKey: "key", webSocketFactory });
  await assert.rejects(provider.createSession({ signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(webSocketFactory.mock.calls.length, 0);
});

test.each(["error", "close", "timeout", "abort", "open-abort", "send", "closed"])(
  "cleans up pending connection on %s", async (mode) => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    if (mode === "closed") socket.readyState = 3;
    const controller = new AbortController();
    const pending = connect(socket, controller.signal);
    const rejected = assert.rejects(pending, mode.includes("abort")
      ? { name: "AbortError" }
      : /connect|closed|timed out|send failed/);
    if (mode === "send") socket.send = () => { throw new Error("send failed"); };
    if (mode === "send" || mode === "open-abort") socket.open();
    if (mode.includes("abort")) controller.abort();
    if (mode === "error") socket.emit("error", new Error("offline"));
    if (mode === "close") socket.emit("close", 1006, Buffer.from("offline"));
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(15000);
    await rejected;
    socket.open();
    assert.equal(socket.sent.length, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(socket.listenerCount, 0);
    assert.equal(vi.getTimerCount(), 0);
  }
);

test.each([2, 3])("factory abort takes precedence over socket state %i", async (readyState) => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  const provider = new OpenAIRealtimeSTTProvider({
    apiKey: "key",
    webSocketFactory() {
      controller.abort();
      socket.readyState = readyState;
      return socket;
    }
  });
  await assert.rejects(provider.createSession({ signal: controller.signal }), { name: "AbortError" });
  assert.equal(socket.listenerCount, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.deepEqual(socket.sent, []);
});

test("abort inside the factory rejects once and guards asynchronous handshake errors", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  socket.close = () => { socket.readyState = 2; };
  const provider = new OpenAIRealtimeSTTProvider({
    apiKey: "key",
    webSocketFactory() {
      controller.abort();
      return socket;
    }
  });
  await assert.rejects(provider.createSession({ signal: controller.signal }), { name: "AbortError" });
  assert.equal(socket.listenerCount, 2);
  socket.emit("error", new Error("aborted handshake"));
  socket.emit("close", 1006);
  assert.equal(socket.listenerCount, 0);
});

test.each(["abort", "close"])("%s discards queued and late frames and closes once", async (mode) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const { session, socket } = await opened(controller.signal);
  assert.equal(vi.getTimerCount(), 0);
  const iterator = session[Symbol.asyncIterator]();
  socket.message(delta);
  if (mode === "abort") controller.abort();
  session.close();
  session.close();
  socket.message(final);
  socket.emit("error", new Error("late"));
  socket.emit("close", 1000);
  assert.equal((await iterator.next()).done, true);
  assert.throws(() => session.appendAudio(Uint8Array.of(0, 1)), /not open/);
  assert.throws(() => session.commit(), /not open/);
  assert.equal(socket.closeCalls.length, 1);
  assert.equal(socket.listenerCount, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test.each(["error", "close"])("transport %s after commit settles pending reads exactly once", async (mode) => {
  const { session, socket } = await opened();
  session.appendAudio(Uint8Array.of(1, 0));
  session.commit();
  const iterator = session[Symbol.asyncIterator]();
  const first = iterator.next();
  const second = iterator.next();
  if (mode === "error") socket.emit("error", new Error("connection lost"));
  socket.emit("close", 1006, Buffer.from("gone"));
  socket.message(final);
  assert.equal((await first).value.code, mode === "error" ? "websocket_error" : "websocket_closed");
  assert.equal((await second).done, true);
  assert.equal(socket.listenerCount, 0);
});

test("validates PCM16, backpressure and repeated commits before sending", async () => {
  const { session, socket } = await opened();
  for (const size of [0, 1, 15 * 1024 * 1024 + 2]) {
    assert.throws(() => session.appendAudio(new Uint8Array(size)), /PCM16|exceed/);
  }
  socket.bufferedAmount = 20 * 1024 * 1024;
  assert.throws(() => session.appendAudio(Uint8Array.of(1, 0)), /buffer is full/);
  assert.throws(() => session.commit(), /empty/);
  socket.bufferedAmount = 0;
  session.appendAudio(Uint8Array.of(9, 1, 0, 9).subarray(1, 3));
  session.commit();
  assert.equal(JSON.parse(socket.sent[1]).audio, "AQA=");
  assert.throws(() => session.commit(), /empty/);
  socket.send = () => { throw new Error("send failed"); };
  assert.throws(() => session.appendAudio(Uint8Array.of(2, 0)), /send failed/);
  assert.equal(socket.listenerCount, 0);
  assert.equal(socket.closeCalls.length, 1);
});

test("malformed JSON and invalid transcription fields produce error events", async () => {
  const { session, socket } = await opened();
  const iterator = session[Symbol.asyncIterator]();
  for (const raw of ["{", "null", "[]", "{}", 5, new ArrayBuffer(1)]) {
    socket.emit("message", raw);
    assert.equal((await iterator.next()).value.code, "invalid_server_event");
  }
  for (const event of [
    { ...delta, item_id: "" }, { ...delta, delta: 5 }, { ...final, transcript: null },
    { ...final, content_index: -1 }, { ...delta, content_index: 0.5 }
  ]) {
    socket.message(event);
    assert.equal((await iterator.next()).value.code, "invalid_transcription_event");
  }
  socket.message({ type: eventType + "failed", error: { type: "invalid_audio" } });
  assert.equal((await iterator.next()).value.code, "invalid_audio");
  session.close();
});

test("decodes fragmented UTF-8 and ignores late deltas and duplicate completion per item", async () => {
  const { session, socket } = await opened();
  const iterator = session[Symbol.asyncIterator]();
  socket.message({ type: "session.created" });
  socket.message({ ...delta, delta: "" });
  const bytes = Buffer.from(JSON.stringify(delta));
  const split = bytes.indexOf("你") + 1;
  socket.emit("message", [bytes.subarray(0, split), bytes.subarray(split)]);
  socket.message(final);
  socket.message(delta);
  socket.message(final);
  socket.message({ ...delta, item_id: "b" });
  assert.equal((await iterator.next()).value.delta, "你");
  assert.equal((await iterator.next()).value.transcript, "你好");
  assert.equal((await iterator.next()).value.itemId, "b");
  session.close();
});
