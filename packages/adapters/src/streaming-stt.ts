export interface StreamingSTTAudioFormat {
  readonly encoding: string;
  readonly sampleRateHz: number;
  readonly channels: number;
}

export interface StreamingSTTSessionOptions {
  language?: string;
  signal?: AbortSignal;
}

export interface StreamingSTTDeltaEvent {
  type: "delta";
  itemId: string;
  contentIndex: number;
  delta: string;
  providerEventId?: string;
}

export interface StreamingSTTCompletedEvent {
  type: "completed";
  itemId: string;
  contentIndex: number;
  transcript: string;
  providerEventId?: string;
}

export interface StreamingSTTErrorEvent {
  type: "error";
  message: string;
  code?: string;
  providerEventId?: string;
}

export type StreamingSTTEvent =
  | StreamingSTTDeltaEvent
  | StreamingSTTCompletedEvent
  | StreamingSTTErrorEvent;

/**
 * A single bidirectional streaming speech-to-text connection.
 *
 * Audio passed to appendAudio must match inputFormat. Events can be consumed
 * with `for await`; iteration ends when the session closes.
 */
export interface StreamingSTTSession extends AsyncIterable<StreamingSTTEvent> {
  readonly inputFormat: StreamingSTTAudioFormat;
  appendAudio(audio: Uint8Array): void;
  commit(): void;
  close(code?: number, reason?: string): void;
}

export interface StreamingSTTProvider {
  createSession(
    options?: StreamingSTTSessionOptions
  ): Promise<StreamingSTTSession>;
}

/**
 * The small WebSocket surface used by the adapter. Keeping this structural
 * makes it possible to inject `ws` in Node.js and a fake socket in tests.
 */
export interface StreamingSTTWebSocket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  off?(event: string, listener: (...args: never[]) => void): this;
  terminate?(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: unknown) => void): this;
  on(event: "error", listener: (error: unknown) => void): this;
  on(
    event: "close",
    listener: (code: number, reason: unknown) => void
  ): this;
}

export interface StreamingSTTWebSocketFactoryOptions {
  headers: Record<string, string>;
}

export type StreamingSTTWebSocketFactory = (
  url: string,
  options: StreamingSTTWebSocketFactoryOptions
) => StreamingSTTWebSocket;

export type OpenAIRealtimeTranscriptionDelay =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export interface OpenAIRealtimeSTTProviderConfig {
  webSocketFactory: StreamingSTTWebSocketFactory;
  apiKey?: string;
  url?: string;
  model?: string;
  language?: string;
  delay?: OpenAIRealtimeTranscriptionDelay;
}

interface OpenAIRealtimeServerEvent {
  type?: unknown;
  event_id?: unknown;
  item_id?: unknown;
  content_index?: unknown;
  delta?: unknown;
  transcript?: unknown;
  error?: {
    code?: unknown;
    message?: unknown;
    type?: unknown;
  };
}

const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
const OPENAI_REALTIME_TRANSCRIPTION_MODEL = "gpt-realtime-whisper";
const OPENAI_REALTIME_MAX_APPEND_BYTES = 15 * 1024 * 1024;
const PCM16_24KHZ_MONO: StreamingSTTAudioFormat = {
  encoding: "pcm_s16le",
  sampleRateHz: 24000,
  channels: 1
};

export class OpenAIRealtimeSTTProvider implements StreamingSTTProvider {
  private readonly apiKey: string;
  private readonly url: string;
  private readonly model: string;
  private readonly language?: string;
  private readonly delay?: OpenAIRealtimeTranscriptionDelay;
  private readonly webSocketFactory: StreamingSTTWebSocketFactory;

  constructor(config: OpenAIRealtimeSTTProviderConfig) {
    this.apiKey =
      firstNonEmpty(
        config.apiKey,
        process.env.STT_API_KEY,
        process.env.OPENAI_API_KEY
      ) ?? "";
    this.url =
      firstNonEmpty(config.url, process.env.STT_REALTIME_URL) ??
      OPENAI_REALTIME_URL;
    this.model =
      firstNonEmpty(config.model, process.env.STT_REALTIME_MODEL) ??
      OPENAI_REALTIME_TRANSCRIPTION_MODEL;
    this.language = firstNonEmpty(config.language);
    this.delay = config.delay;
    this.webSocketFactory = config.webSocketFactory;
  }

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  async createSession(
    options: StreamingSTTSessionOptions = {}
  ): Promise<StreamingSTTSession> {
    if (!this.apiKey) {
      throw new Error("STT_API_KEY or OPENAI_API_KEY is required");
    }

    if (options.signal?.aborted) {
      throw abortError();
    }

    const socket = this.webSocketFactory(
      realtimeUrlWithModel(this.url, this.model),
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`
        }
      }
    );
    const session = new OpenAIRealtimeSTTSession(socket, {
      model: this.model,
      language: firstNonEmpty(options.language, this.language),
      delay: this.delay,
      signal: options.signal
    });

    await session.initialize();
    return session;
  }
}

interface OpenAIRealtimeSTTSessionConfig {
  model: string;
  language?: string;
  delay?: OpenAIRealtimeTranscriptionDelay;
  signal?: AbortSignal;
}

class OpenAIRealtimeSTTSession implements StreamingSTTSession {
  readonly inputFormat = PCM16_24KHZ_MONO;

  private readonly events = new AsyncEventQueue<StreamingSTTEvent>();
  private readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private opened = false;
  private initialized = false;
  private closed = false;
  private readonly completed = new Set<string>();
  private hasUncommittedAudio = false;
  private abortHandler?: () => void;

  constructor(
    private readonly socket: StreamingSTTWebSocket,
    private readonly config: OpenAIRealtimeSTTSessionConfig
  ) {
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    socket.on("open", this.onOpen);
    socket.on("message", this.onMessage);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private readonly onOpen = () => this.handleOpen();
  private readonly onMessage = (data: unknown) => this.handleMessage(data);
  private readonly onError = (error: unknown) => this.handleSocketError(error);
  private readonly onClose = (code: number, reason: unknown) => this.handleSocketClose(code, reason);

  async initialize(): Promise<void> {
    this.abortHandler = () => {
      this.rejectReady(abortError());
      this.close(1000, "aborted");
    };
    this.config.signal?.addEventListener("abort", this.abortHandler, { once: true });
    // A synchronous factory abort takes precedence over the returned socket state.
    if (this.config.signal?.aborted) {
      this.abortHandler();
    } else if (this.socket.readyState === 1) {
      queueMicrotask(this.onOpen);
    } else if (this.socket.readyState > 1) {
      this.rejectReady(new Error("Realtime STT socket is already closing or closed"));
    }

    const timer = setTimeout(() => {
      this.rejectReady(new Error("Realtime STT connection timed out"));
    }, 15_000);
    try {
      await this.ready;
      if (this.config.signal?.aborted) throw abortError();
      this.assertOpen();
      this.send({
        type: "session.update",
        session: {
          type: "transcription",
          audio: {
            input: {
              format: {
                type: "audio/pcm",
                rate: 24000
              },
              transcription: compactObject({
                model: this.config.model,
                language: this.config.language,
                delay: this.config.delay
              }),
              turn_detection: null
            }
          }
        }
      });
      if (this.config.signal?.aborted) throw abortError();
      this.assertOpen();
      this.initialized = true;
    } catch (error) {
      this.close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  appendAudio(audio: Uint8Array): void {
    this.assertActive();
    if (!(audio instanceof Uint8Array) || !audio.byteLength || audio.byteLength % 2 !== 0) {
      throw new Error("Realtime STT requires non-empty PCM16 audio with an even byte length");
    }
    if (audio.byteLength > OPENAI_REALTIME_MAX_APPEND_BYTES) {
      throw new Error(
        `Realtime STT audio chunks cannot exceed ${OPENAI_REALTIME_MAX_APPEND_BYTES} bytes`
      );
    }

    if ((this.socket.bufferedAmount ?? 0) + 4 * Math.ceil(audio.byteLength / 3) >
        4 * Math.ceil(OPENAI_REALTIME_MAX_APPEND_BYTES / 3)) {
      throw new Error("Realtime STT WebSocket send buffer is full");
    }
    this.send({
      type: "input_audio_buffer.append",
      audio: Buffer.from(
        audio.buffer,
        audio.byteOffset,
        audio.byteLength
      ).toString("base64")
    });
    this.hasUncommittedAudio = true;
  }

  commit(): void {
    this.assertActive();
    if (!this.hasUncommittedAudio) {
      throw new Error("Cannot commit an empty realtime STT audio buffer");
    }

    this.send({ type: "input_audio_buffer.commit" });
    this.hasUncommittedAudio = false;
  }

  close(code = 1000, reason = "client closed"): void {
    if (this.closed) {
      return;
    }

    this.finish(true);
    this.closeSocket(code, reason);
  }

  private finish(discard: boolean): void {
    this.closed = true;
    this.removeAbortHandler();
    this.rejectReady(new Error("Realtime STT session closed before connecting"));
    this.events.end(discard);
    this.socket.off?.("open", this.onOpen);
    this.socket.off?.("message", this.onMessage);
    this.socket.off?.("error", this.onError);
    this.socket.off?.("close", this.onClose);
  }

  private closeSocket(code: number, reason: string): void {
    if (this.socket.readyState === 3) return;
    // ws emits an asynchronous error when closing during the handshake.
    // Keep a temporary guard without retaining the session.
    const socket = this.socket;
    const ignore = () => {};
    const cleanup = () => {
      socket.off?.("error", ignore);
      socket.off?.("close", cleanup);
    };
    if (socket.off) socket.on("error", ignore).on("close", cleanup);
    try {
      socket.close(code, reason);
    } catch {
      try {
        socket.terminate?.();
      } catch {
        // Best effort when the transport itself failed.
      }
    }
    if (socket.readyState !== 2) cleanup();
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamingSTTEvent> {
    return this.events[Symbol.asyncIterator]();
  }

  private handleOpen(): void {
    if (this.opened || this.closed) {
      return;
    }
    this.opened = true;
    this.resolveReady();
  }

  private handleMessage(data: unknown): void {
    if (this.closed) {
      return;
    }

    let event: OpenAIRealtimeServerEvent;
    try {
      event = JSON.parse(webSocketMessageToText(data)) as OpenAIRealtimeServerEvent;
      if (!event || typeof event.type !== "string" || !event.type) {
        throw new Error("Missing event type");
      }
    } catch {
      this.events.push({
        type: "error",
        code: "invalid_server_event",
        message: "OpenAI Realtime STT returned invalid JSON or event type"
      });
      return;
    }

    const providerEventId = optionalString(event.event_id);
    switch (event.type) {
      case "conversation.item.input_audio_transcription.delta":
      case "conversation.item.input_audio_transcription.completed": {
        const isDelta = event.type.endsWith(".delta");
        const text = isDelta ? event.delta : event.transcript;
        if (
          typeof event.item_id !== "string" || !event.item_id.trim() ||
          typeof event.content_index !== "number" ||
          !Number.isSafeInteger(event.content_index) || event.content_index < 0 ||
          typeof text !== "string"
        ) {
          this.events.push(invalidTranscriptionEvent(event.type, providerEventId));
          return;
        }
        const key = `${event.item_id}:${event.content_index}`;
        if (this.completed.has(key)) return;
        const metadata = {
          itemId: event.item_id,
          contentIndex: event.content_index,
          ...(providerEventId ? { providerEventId } : {})
        };
        if (isDelta) {
          if (text) this.events.push({ type: "delta", ...metadata, delta: text });
        } else {
          this.completed.add(key);
          this.events.push({ type: "completed", ...metadata, transcript: text });
        }
        return;
      }
      case "conversation.item.input_audio_transcription.failed":
      case "error": {
        const code = optionalString(event.error?.code ?? event.error?.type);
        const message =
          optionalString(event.error?.message) ??
          "OpenAI Realtime STT returned an unknown error";
        this.events.push({
          type: "error",
          message,
          ...(code ? { code } : {}),
          ...(providerEventId ? { providerEventId } : {})
        });
      }
    }
  }

  private handleSocketError(error: unknown): void {
    if (!this.opened) {
      this.rejectReady(
        new Error(`Could not connect to OpenAI Realtime STT: ${errorMessage(error)}`)
      );
      return;
    }
    if (this.closed) {
      return;
    }

    this.events.push({
      type: "error",
      code: "websocket_error",
      message: `OpenAI Realtime STT WebSocket error: ${errorMessage(error)}`
    });
    this.finish(false);
    this.closeSocket(1011, "transport error");
  }

  private handleSocketClose(code: number, reason: unknown): void {
    if (!this.opened) {
      this.rejectReady(
        new Error(
          `OpenAI Realtime STT WebSocket closed before connecting (${code}): ${webSocketCloseReason(reason)}`
        )
      );
    }
    if (this.closed) {
      return;
    }

    if (this.opened) {
      this.events.push({
        type: "error",
        code: "websocket_closed",
        message: `OpenAI Realtime STT WebSocket closed (${code}): ${webSocketCloseReason(reason)}`
      });
    }
    this.finish(false);
  }

  private assertOpen(): void {
    if (!this.opened || this.closed || this.socket.readyState !== 1) {
      throw new Error("OpenAI Realtime STT WebSocket is not open");
    }
  }

  private assertActive(): void {
    this.assertOpen();
    if (!this.initialized) {
      throw new Error("OpenAI Realtime STT session is not initialized");
    }
  }

  private send(event: object): void {
    this.assertOpen();
    try {
      this.socket.send(JSON.stringify(event));
    } catch (error) {
      this.close(1011, "send failed");
      throw error;
    }
  }

  private removeAbortHandler(): void {
    if (!this.abortHandler) {
      return;
    }
    this.config.signal?.removeEventListener("abort", this.abortHandler);
    this.abortHandler = undefined;
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<
    (result: IteratorResult<T>) => void
  > = [];
  private ended = false;

  push(value: T): void {
    if (this.ended) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value, done: false });
      return;
    }
    this.values.push(value);
  }

  end(discard: boolean): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (discard) this.values.length = 0;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.values.shift();
        if (value !== undefined) {
          return Promise.resolve({ value, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      }
    };
  }
}

function realtimeUrlWithModel(value: string, model: string): string {
  const url = new URL(value);
  url.searchParams.set("model", model);
  return url.toString();
}

function compactObject<T extends Record<string, unknown>>(
  value: T
): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  ) as Partial<T>;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0)?.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function invalidTranscriptionEvent(
  eventType: string,
  providerEventId?: string
): StreamingSTTErrorEvent {
  return {
    type: "error",
    code: "invalid_transcription_event",
    message: `OpenAI Realtime STT returned an invalid ${eventType} event`,
    ...(providerEventId ? { providerEventId } : {})
  };
}

function webSocketMessageToText(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8"
    );
  }
  if (Array.isArray(data)) {
    if (data.every((part) => part instanceof Uint8Array)) {
      return Buffer.concat(data).toString("utf8");
    }
    return data.map(webSocketMessageToText).join("");
  }
  throw new Error("unsupported WebSocket message type");
}

function webSocketCloseReason(reason: unknown): string {
  try {
    const text = webSocketMessageToText(reason);
    return text.length > 0 ? text : "no reason provided";
  } catch {
    return "no reason provided";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(): Error {
  const error = new Error("Realtime STT session creation was aborted");
  error.name = "AbortError";
  return error;
}
