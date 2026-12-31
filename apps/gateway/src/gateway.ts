import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type {
  LLMMessage,
  LLMProvider,
  STTProvider,
  StreamingSTTProvider,
  StreamingSTTSession,
  TTSProvider
} from "@open-gpt-live/adapters";
import {
  MAX_AUDIO_BYTES,
  WS_EVENTS,
  isMetadata,
  parseClientMessage,
  type AudioChunkMessage,
  type ClientMessage,
  type LlmDoneMessage,
  type ServerMessage
} from "@open-gpt-live/protocol";
import { WebSocket, WebSocketServer } from "ws";
import { safeMessage } from "./logger.js";

export const DEFAULT_MAX_AUDIO_TURN_BYTES = MAX_AUDIO_BYTES;
const MAX_WS_PAYLOAD = 4 * Math.ceil(MAX_AUDIO_BYTES / 3) + 4096;
const MAX_HISTORY_TURNS = 32;
const MAX_HISTORY_CHARS = 131_072;
const MAX_AUDIO_FRAMES = 65_536;

const defaultSystemPrompt =
  "You are OpenGPT Live, a concise realtime AI assistant. Answer clearly and keep context from the conversation.";

export interface GatewayProviders {
  llm: LLMProvider;
  stt: STTProvider;
  streamingStt?: StreamingSTTProvider;
  tts?: TTSProvider;
}

export interface GatewayServerOptions {
  providers: GatewayProviders;
  port?: number;
  host?: string;
  allowedOrigins?: string[];
  maxAudioTurnBytes?: number;
  livePartialInitialIntervalMs?: number;
  livePartialLongTurnIntervalMs?: number;
  livePartialLongTurnAfterMs?: number;
  streamingSttFinalTimeoutMs?: number;
  ttsSegmentMinLength?: number;
  ttsSegmentMaxLength?: number;
  ttsFormat?: string;
  ttsVoice?: string;
  systemPrompt?: string;
  createId?: () => string;
  now?: () => number;
  logger?: GatewayLogger;
  healthDetails?: Record<string, string | number | boolean>;
}

export interface GatewayServerHandle {
  readonly webSocketServer: WebSocketServer;
  readonly httpServer: HttpServer;
  readonly port: number;
  close(): Promise<void>;
}

export interface GatewayLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

interface GatewayConfig {
  maxAudioTurnBytes: number;
  livePartialInitialIntervalMs: number;
  livePartialLongTurnIntervalMs: number;
  livePartialLongTurnAfterMs: number;
  streamingSttFinalTimeoutMs: number;
  ttsSegmentMinLength: number;
  ttsSegmentMaxLength: number;
  ttsFormat: string;
  ttsVoice?: string;
  systemPrompt: string;
  createId: () => string;
  now: () => number;
  logger: GatewayLogger;
}

const noopLogger: GatewayLogger = {
  info() {},
  warn() {},
  error() {}
};

interface ActiveRun {
  requestId: string;
  controller: AbortController;
  stage: "llm_streaming" | "tts_streaming" | "done" | "interrupted" | "error";
  text: string;
  interrupted: boolean;
  llmDoneSent: boolean;
  ttsStarted: boolean;
  ttsEnded: boolean;
  ttsSequence: number;
  ttsSegmentIndex: number;
  timing: RequestTiming;
}

interface RequestTiming {
  kind: "text" | "ptt" | "live";
  sttPath?: "batch" | "realtime" | "batch_fallback";
  requestStartedAt: number;
  speechStartedAt?: number;
  speechEndedAt?: number;
  firstPartialAt?: number;
  finalTranscriptAt?: number;
  llmStartedAt?: number;
  firstLlmDeltaAt?: number;
  ttsStartedAt?: number;
  firstTtsChunkAt?: number;
}

interface SessionState {
  sessionId: string;
  history: LLMMessage[];
  current?: ActiveRun;
  audioTurn?: ActiveAudioTurn;
}

interface ActiveAudioTurn {
  requestId: string;
  turnMode: "ptt" | "live";
  state: "recording" | "transcribing" | "done" | "error";
  mimeType: string;
  chunks: Buffer[];
  byteLength: number;
  lastSequence: number;
  startedAt: number;
  partialSequence: number;
  lastPartialAt: number;
  partialInFlight: boolean;
  controllers: Set<AbortController>;
  streaming?: ActiveStreamingTranscription;
  timing: RequestTiming;
  latencyLogged: boolean;
}

interface ActiveStreamingTranscription {
  controller: AbortController;
  session?: StreamingSTTSession;
  transcript: string;
  failure?: "connect" | "stream" | "append" | "commit" | "timeout";
  finish?: (transcript: string) => void;
}

export async function createGatewayServer(
  options: GatewayServerOptions
): Promise<GatewayServerHandle> {
  const config: GatewayConfig = {
    maxAudioTurnBytes:
      options.maxAudioTurnBytes ?? DEFAULT_MAX_AUDIO_TURN_BYTES,
    livePartialInitialIntervalMs: options.livePartialInitialIntervalMs ?? 2_000,
    livePartialLongTurnIntervalMs: options.livePartialLongTurnIntervalMs ?? 5_000,
    livePartialLongTurnAfterMs: options.livePartialLongTurnAfterMs ?? 30_000,
    streamingSttFinalTimeoutMs: options.streamingSttFinalTimeoutMs ?? 15_000,
    ttsSegmentMinLength: options.ttsSegmentMinLength ?? 24,
    ttsSegmentMaxLength: options.ttsSegmentMaxLength ?? 240,
    ttsFormat: options.ttsFormat ?? "mp3",
    ttsVoice: options.ttsVoice,
    systemPrompt: options.systemPrompt ?? defaultSystemPrompt,
    createId: options.createId ?? randomUUID,
    now: options.now ?? (() => performance.now()),
    logger: options.logger ?? noopLogger
  };

  validateConfig(config);

  const startedAt = Date.now();
  const httpServer = createServer((request, response) => {
    if (request.method === "GET" && (request.url === "/healthz" || request.url === "/health")) {
      const body = JSON.stringify({
        ...options.healthDetails,
        status: "ok",
        service: "open-gpt-live-gateway",
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        connections: webSocketServer.clients.size
      });
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      response.end(body);
      return;
    }
    response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "not_found" }));
  });
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const webSocketServer = new WebSocketServer({
    server: httpServer,
    maxPayload: MAX_WS_PAYLOAD,
    verifyClient: ({ origin }, done) => {
      if (allowedOrigins.size === 0 || !origin || allowedOrigins.has(origin)) {
        done(true);
        return;
      }
      done(false, 403, "Origin is not allowed");
    }
  });

  webSocketServer.on("error", (error) => {
    config.logger.error("gateway.socket_error", { error });
  });

  webSocketServer.on("connection", (socket) => {
    const connection = new GatewayConnection(
      socket,
      options.providers,
      config
    );
    connection.start();
  });

  try {
    await listenHttpServer(httpServer, options.port ?? 0, options.host);
  } catch (error) {
    await closeWebSocketServer(webSocketServer);
    throw error;
  }
  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    await closeWebSocketServer(webSocketServer);
    await closeHttpServer(httpServer);
    throw new Error("Gateway did not bind to a TCP port");
  }

  let closing: Promise<void> | undefined;
  const shutdown = async () => {
    const httpClosed = closeHttpServer(httpServer);
    httpServer.closeAllConnections();
    for (const client of webSocketServer.clients) client.terminate();
    await Promise.all([closeWebSocketServer(webSocketServer), httpClosed]);
  };
  return {
    webSocketServer,
    httpServer,
    port: address.port,
    close: () => closing ??= shutdown()
  };
}

class GatewayConnection {
  private readonly session: SessionState;
  private disposed = false;
  private readonly retiredAudioIds = new Set<string>();
  private speechOnlyErrors = false;
  private messageQueue = Promise.resolve();

  constructor(
    private readonly socket: WebSocket,
    private readonly providers: GatewayProviders,
    private readonly config: GatewayConfig
  ) {
    this.session = {
      sessionId: config.createId(),
      history: [{ role: "system", content: config.systemPrompt }]
    };
  }

  start(): void {
    this.config.logger.info("session.connected", {
      sessionId: this.session.sessionId
    });
    this.send({
      type: WS_EVENTS.SESSION_START,
      sessionId: this.session.sessionId,
      status: "ready",
      speechOnlyErrors: true
    });

    this.socket.on("message", (raw) => {
      const message = raw.toString();
      this.messageQueue = this.messageQueue
        .then(() => this.handleRawMessage(message))
        .catch((error: unknown) => {
          this.send({
            type: "error",
            message:
              error instanceof Error
                ? error.message
                : "Unknown gateway message error"
          });
        });
    });
    this.socket.on("error", (error) => {
      this.config.logger.warn("session.socket_error", {
        sessionId: this.session.sessionId,
        error: error.message
      });
      this.dispose("websocket error");
      if (this.socket.readyState !== WebSocket.CLOSED) {
        this.socket.terminate();
      }
    });
    this.socket.once("close", () => {
      this.dispose("socket closed");
    });
  }

  private isConnected(): boolean {
    return !this.disposed && this.socket.readyState === WebSocket.OPEN;
  }

  private isActiveRequest(requestId: string): boolean {
    return requestId === this.session.current?.requestId || requestId === this.session.audioTurn?.requestId;
  }

  private handleRawMessage(raw: string): void {
    if (!this.isConnected()) {
      return;
    }

    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      this.send({ type: "error", message: "Invalid JSON message" });
      return;
    }

    const result = parseClientMessage(input);
    if (!result.success) {
      const turn = this.session.audioTurn;
      let requestId: string | undefined;
      if (input && typeof input === "object" && "type" in input && "requestId" in input) {
        if (
          input.type === WS_EVENTS.AUDIO_CHUNK &&
          turn?.state === "recording" &&
          turn.timing.speechEndedAt === undefined &&
          input.requestId === turn.requestId
        ) {
          this.rejectAudioTurn(turn, result.error);
          return;
        }
        // A scoped error cancels the request in the browser. A malformed
        // submission must not cancel a turn that has already been accepted.
        if (
          (input.type === WS_EVENTS.USER_TEXT || input.type === WS_EVENTS.AUDIO_CHUNK) &&
          isMetadata(input.requestId) &&
          !this.isActiveRequest(input.requestId) &&
          (input.type !== WS_EVENTS.AUDIO_CHUNK || !this.retiredAudioIds.has(input.requestId))
        ) {
          requestId = input.requestId;
        }
      }
      this.send({
        type: "error",
        requestId,
        message: `Invalid client message: ${result.error}`
      });
      return;
    }

    this.handleMessage(result.data);
  }

  private handleMessage(message: ClientMessage): void {
    if (message.type === WS_EVENTS.SESSION_START) {
      if (message.speechOnlyErrors !== undefined) {
        this.speechOnlyErrors = message.speechOnlyErrors;
        if (!message.sessionId) return;
      }
      if (message.sessionId) {
        this.session.sessionId = message.sessionId;
      }
      this.send({
        type: WS_EVENTS.SESSION_START,
        sessionId: this.session.sessionId,
        status: "ready"
      });
      return;
    }

    if (message.type === WS_EVENTS.INTERRUPT) {
      if (this.session.audioTurn) {
        this.cancelAudioTurn(
          message.requestId ?? this.session.audioTurn.requestId,
          message.reason ?? "user interrupt"
        );
      }
      this.interruptCurrentRun(
        message.reason ?? "user interrupt",
        message.requestId
      );
      return;
    }

    if (message.type === WS_EVENTS.PLAYBACK_ACK) {
      return;
    }

    if (message.type === WS_EVENTS.VAD_SPEECH_START) {
      this.startLiveAudioTurn(message.requestId);
      return;
    }

    if (message.type === WS_EVENTS.VAD_SPEECH_END) {
      if (message.reason === "cancelled") {
        this.cancelAudioTurn(message.requestId, "client cancelled live turn");
        return;
      }
      void this.finishLiveAudioTurn(message.requestId);
      return;
    }

    if (message.type === WS_EVENTS.USER_TEXT) {
      if (message.requestId && this.isActiveRequest(message.requestId)) return;
      const text = message.text.trim();
      this.supersedeAudioTurn();
      void this.handleUserText(
        message.requestId ?? this.config.createId(),
        text
      );
      return;
    }

    void this.handleAudioChunk(message);
  }

  private async handleUserText(
    requestId: string,
    text: string,
    timing: RequestTiming = {
      kind: "text",
      requestStartedAt: this.config.now()
    }
  ): Promise<void> {
    if (this.session.current) {
      this.interruptCurrentRun("new user message");
    }

    // Sending a transcript or the previous turn's terminal events can dispose
    // the connection synchronously, before the next controller exists.
    if (this.isConnected()) await this.streamAssistantResponse(requestId, timing, text);
  }

  private async handleAudioChunk(message: AudioChunkMessage): Promise<void> {
    const { requestId, sequence, turnMode, mimeType } = message;
    let turn = this.session.audioTurn;
    if (turn?.requestId !== requestId) {
      if (this.retiredAudioIds.has(requestId) || this.session.current?.requestId === requestId) return;
      if (sequence !== 0 || turnMode === "live") {
        this.send({ type: "error", requestId, message: "Unexpected audio.chunk for inactive turn" });
        return;
      }
      turn = this.startAudioTurn(requestId, "ptt", mimeType);
      if (!turn) return;
    }
    if (turn.state !== "recording" || turn.timing.speechEndedAt !== undefined) {
      return;
    }
    if (sequence !== turn.lastSequence + 1) {
      this.rejectAudioTurn(turn, `Expected audio.chunk sequence ${turn.lastSequence + 1}`);
      return;
    }
    if ((turnMode && turn.turnMode !== turnMode) || (turn.byteLength && turn.mimeType !== mimeType)) {
      this.rejectAudioTurn(turn, "Audio format or turn mode changed during recording");
      return;
    }
    turn.lastSequence = sequence;
    turn.mimeType = mimeType;
    if (message.chunk) {
      const bytes = Buffer.byteLength(message.chunk, "base64");
      if (turn.byteLength + bytes > this.config.maxAudioTurnBytes || turn.chunks.length >= MAX_AUDIO_FRAMES) {
        this.config.logger.warn("audio.rejected", {
          sessionId: this.session.sessionId, requestId, reason: "size_limit"
        });
        this.rejectAudioTurn(turn, "Audio turn is too large to transcribe");
        return;
      }
      const chunk = Buffer.from(message.chunk, "base64");
      turn.chunks.push(chunk);
      turn.byteLength += chunk.byteLength;
      this.appendStreamingAudio(turn, chunk);
    }

    if (!message.isFinal) {
      this.maybeSchedulePartialTranscription(turn);
      return;
    }

    turn.timing.speechEndedAt ??= this.config.now();

    if (turn.turnMode === "live") {
      return;
    }

    await this.finishAudioTurn(turn);
  }

  private rejectAudioTurn(turn: ActiveAudioTurn, message: string): void {
    turn.state = "error";
    this.deleteAudioTurn(turn, message);
    this.send({ type: "error", requestId: turn.requestId, message });
    this.send({ type: WS_EVENTS.LLM_DONE, requestId: turn.requestId, reason: "error" });
  }

  // A single-frame PTT replay also has sequence zero. Remember recent IDs
  // after completion or replacement, but allow explicit cancellation/error retries.
  private retireAudioId(requestId: string): void {
    this.retiredAudioIds.add(requestId);
    if (this.retiredAudioIds.size > 64) {
      this.retiredAudioIds.delete(this.retiredAudioIds.values().next().value!);
    }
  }

  private supersedeAudioTurn(): void {
    const turn = this.session.audioTurn;
    if (turn) {
      this.retireAudioId(turn.requestId);
      this.deleteAudioTurn(turn, "new request");
      this.send({ type: WS_EVENTS.LLM_DONE, requestId: turn.requestId, reason: "interrupted" });
    }
  }

  private startAudioTurn(
    requestId: string,
    turnMode: "ptt" | "live",
    mimeType: string
  ): ActiveAudioTurn | undefined {
    this.supersedeAudioTurn();
    this.interruptCurrentRun("new audio turn");
    if (!this.isConnected()) return;
    const startedAt = this.config.now();
    const turn: ActiveAudioTurn = {
      requestId, turnMode, mimeType,
      state: "recording",
      chunks: [],
      byteLength: 0,
      lastSequence: -1,
      startedAt,
      partialSequence: 0,
      lastPartialAt: startedAt,
      partialInFlight: false,
      controllers: new Set(),
      timing: {
        kind: turnMode,
        sttPath: turnMode === "live" && this.providers.streamingStt ? "realtime" : "batch",
        requestStartedAt: startedAt,
        speechStartedAt: startedAt
      },
      latencyLogged: false
    };
    this.session.audioTurn = turn;
    return turn;
  }

  private startLiveAudioTurn(requestId: string): void {
    if (this.isActiveRequest(requestId) || this.retiredAudioIds.has(requestId)) return;
    const turn = this.startAudioTurn(requestId, "live", "audio/pcm;rate=24000");
    const provider = this.providers.streamingStt;
    if (!turn || !provider) return;
    const streaming = { controller: new AbortController(), transcript: "" };
    turn.streaming = streaming;
    void this.openStreamingSession(turn, streaming, provider);
  }

  private async openStreamingSession(
    turn: ActiveAudioTurn,
    streaming: ActiveStreamingTranscription,
    provider: StreamingSTTProvider
  ): Promise<void> {
    let stage: ActiveStreamingTranscription["failure"] = "connect";
    try {
      const session = await provider.createSession({ signal: streaming.controller.signal });
      if (streaming.controller.signal.aborted) {
        this.closeStreamingSession(session, 1000, "turn no longer active");
        return;
      }
      streaming.session = session;
      // The batch fallback buffer also holds all frames received during connect.
      stage = "append";
      for (const chunk of turn.chunks) session.appendAudio(chunk);
      if (streaming.finish) {
        stage = "commit";
        session.commit();
      }
      stage = "stream";
      for await (const event of session) {
        if (streaming.controller.signal.aborted) return;
        if (event.type === "error") {
          this.stopStreaming(streaming, "stream");
          return;
        }
        if (event.type === "completed") {
          if (!streaming.finish) throw new Error("Realtime STT completed before commit");
          streaming.finish(event.transcript.trim());
          return;
        }
        if (!event.delta) continue;
        streaming.transcript += event.delta;
        if (!streaming.transcript.trim()) continue;
        turn.timing.firstPartialAt ??= this.config.now();
        this.send({
          type: WS_EVENTS.TRANSCRIPT_PARTIAL,
          requestId: turn.requestId,
          text: streaming.transcript,
          sequence: turn.partialSequence++,
          isStable: false
        });
      }
      this.stopStreaming(streaming, "stream");
    } catch {
      this.stopStreaming(streaming, stage);
    }
  }

  private appendStreamingAudio(turn: ActiveAudioTurn, audio: Buffer): void {
    const streaming = turn.streaming;
    if (!streaming || streaming.failure) return;
    try {
      if (!/^audio\/pcm\s*;\s*rate=24000$/i.test(turn.mimeType) || audio.byteLength % 2) {
        throw new Error("Realtime STT requires 24 kHz PCM16");
      }
      streaming.session?.appendAudio(audio);
    } catch {
      this.stopStreaming(streaming, "append");
    }
  }

  private stopStreaming(
    streaming: ActiveStreamingTranscription,
    failure?: ActiveStreamingTranscription["failure"]
  ): void {
    if (streaming.controller.signal.aborted) return;
    // Provider errors and remote close reasons can contain transcript data.
    streaming.failure = failure;
    streaming.finish?.("");
    streaming.controller.abort();
    if (streaming.session) {
      this.closeStreamingSession(streaming.session, failure ? 1011 : 1000, "turn ended");
      streaming.session = undefined;
    }
  }

  private closeStreamingSession(session: StreamingSTTSession, code: number, reason: string): void {
    try {
      session.close(code, reason);
    } catch (error) {
      this.config.logger.warn("stt.close_failed", { error });
    }
  }

  private async finishLiveAudioTurn(requestId: string): Promise<void> {
    const turn = this.session.audioTurn;
    if (turn?.requestId !== requestId || turn.turnMode !== "live" || turn.state !== "recording") return;
    turn.timing.speechEndedAt ??= this.config.now();
    const streaming = turn.streaming;
    if (streaming && turn.byteLength) {
      turn.state = "transcribing";
      const transcript = streaming.failure ? "" : await this.commitStreaming(streaming);
      if (!this.isConnected() || this.session.audioTurn !== turn) return;
      if (transcript) {
        this.completeAudioTurn(turn, transcript);
        return;
      }
      this.config.logger.warn("stt.realtime_fallback", {
        sessionId: this.session.sessionId,
        requestId,
        reason: streaming.failure ?? "empty_transcript"
      });
      this.stopStreaming(streaming);
      turn.streaming = undefined;
      turn.timing.sttPath = "batch_fallback";
      turn.state = "recording";
    }
    await this.finishAudioTurn(turn);
  }

  private commitStreaming(streaming: ActiveStreamingTranscription): Promise<string> {
    // Start the deadline at speech end, including any remaining handshake time.
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.stopStreaming(streaming, "timeout");
      }, this.config.streamingSttFinalTimeoutMs);
      streaming.finish = (text) => {
        clearTimeout(timer);
        streaming.finish = undefined;
        resolve(text);
      };
      try {
        streaming.session?.commit();
      } catch {
        this.stopStreaming(streaming, "commit");
      }
    });
  }

  private completeAudioTurn(turn: ActiveAudioTurn, text: string): void {
    this.retireAudioId(turn.requestId);
    turn.state = "done";
    turn.timing.finalTranscriptAt = this.config.now();
    this.deleteAudioTurn(turn, "transcription completed");
    this.send({ type: WS_EVENTS.TRANSCRIPT_FINAL, requestId: turn.requestId, text });
    void this.handleUserText(turn.requestId, text, turn.timing);
  }

  private async finishAudioTurn(turn: ActiveAudioTurn): Promise<void> {
    if (turn.state !== "recording") {
      return;
    }

    turn.state = "transcribing";
    this.abortTurnControllers(turn, "final transcription started");
    const controller = new AbortController();
    turn.controllers.add(controller);

    try {
      const transcript = await this.transcribeAudio(
        turn,
        Buffer.concat(turn.chunks),
        controller.signal
      );
      if (
        controller.signal.aborted ||
        this.disposed ||
        this.session.audioTurn !== turn
      ) {
        return;
      }

      if (!transcript) {
        this.rejectAudioTurn(turn, "Transcription returned empty text");
        return;
      }
      this.completeAudioTurn(turn, transcript);
    } catch (error) {
      if (controller.signal.aborted || this.disposed) {
        return;
      }
      this.config.logger.error("stt.failed", {
        sessionId: this.session.sessionId,
        requestId: turn.requestId,
        error: toError(error).message
      });
      this.rejectAudioTurn(turn, error instanceof Error ? error.message : "Unknown transcription error");
    } finally {
      turn.controllers.delete(controller);
    }
  }

  private maybeSchedulePartialTranscription(turn: ActiveAudioTurn): void {
    if (
      turn.turnMode !== "live" ||
      turn.state !== "recording" ||
      turn.partialInFlight ||
      (turn.streaming !== undefined && turn.streaming.failure === undefined) ||
      turn.chunks.length === 0
    ) {
      return;
    }

    const now = this.config.now();
    const elapsed = now - turn.startedAt;
    const interval =
      elapsed > this.config.livePartialLongTurnAfterMs
        ? this.config.livePartialLongTurnIntervalMs
        : this.config.livePartialInitialIntervalMs;
    if (now - turn.lastPartialAt < interval) {
      return;
    }

    turn.lastPartialAt = now;
    turn.partialInFlight = true;
    const audio = Buffer.concat(turn.chunks);
    const partialSequence = turn.partialSequence++;
    const controller = new AbortController();
    turn.controllers.add(controller);

    void this.transcribeAudio(turn, audio, controller.signal)
      .then((text) => {
        if (
          text &&
          !controller.signal.aborted &&
          !this.disposed &&
          this.session.audioTurn === turn &&
          turn.state === "recording"
        ) {
          turn.timing.firstPartialAt ??= this.config.now();
          this.send({
            type: WS_EVENTS.TRANSCRIPT_PARTIAL,
            requestId: turn.requestId,
            text,
            sequence: partialSequence,
            isStable: false
          });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        turn.controllers.delete(controller);
        turn.partialInFlight = false;
      });
  }

  private async transcribeAudio(
    turn: ActiveAudioTurn,
    audio: Buffer,
    signal: AbortSignal
  ): Promise<string> {
    if (audio.byteLength === 0) {
      return "";
    }
    const normalized = normalizeAudioForBatchStt(turn.mimeType, audio);
    const result = await this.providers.stt.transcribe(
      {
        data: normalized.data,
        mimeType: normalized.mimeType,
        filename: filenameForMimeType(normalized.mimeType)
      },
      { signal }
    );
    return result.text.trim();
  }

  private async streamAssistantResponse(
    requestId: string,
    timing: RequestTiming,
    userText: string
  ): Promise<void> {
    timing.llmStartedAt = this.config.now();
    const run: ActiveRun = {
      requestId,
      controller: new AbortController(),
      stage: "llm_streaming",
      text: "",
      interrupted: false,
      llmDoneSent: false,
      ttsStarted: false,
      ttsEnded: false,
      ttsSequence: 0,
      ttsSegmentIndex: 0,
      timing
    };

    this.session.current = run;
    const speechOnlyErrors = this.speechOnlyErrors;
    let speechFailed = false;
    let pendingTtsText = "";
    let ttsQueue = Promise.resolve();

    const enqueueTtsSegment = (text: string, isFinalSegment: boolean): void => {
      ttsQueue = ttsQueue
        .then(async () => {
          if (
            speechFailed ||
            run.interrupted ||
            run.controller.signal.aborted ||
            this.session.current !== run
          ) {
            return;
          }
          await this.streamTtsSegment(run, text, isFinalSegment);
        })
        .catch((error: unknown) => {
          if (run.interrupted || run.controller.signal.aborted || this.session.current !== run) {
            return;
          }
          // Stop queued speech without aborting the text stream that shares this signal.
          speechFailed = true;
          this.config.logger.error("tts.failed", {
            sessionId: this.session.sessionId,
            requestId,
            error: toError(error).message
          });
          if (speechOnlyErrors) this.sendTtsEnd(run, "error");
        });
    };

    try {
      for await (const chunk of this.providers.llm.streamText(
        [...this.session.history, { role: "user", content: userText }],
        { signal: run.controller.signal }
      )) {
        if (
          run.interrupted ||
          run.controller.signal.aborted ||
          run.llmDoneSent ||
          this.session.current !== run
        ) {
          break;
        }

        if (!chunk.delta) continue;
        run.text += chunk.delta;
        if (run.timing.firstLlmDeltaAt === undefined) {
          run.timing.firstLlmDeltaAt = this.config.now();
          this.config.logger.info("latency.llm_first_delta", {
            sessionId: this.session.sessionId,
            requestId,
            requestKind: run.timing.kind,
            sttPath: run.timing.sttPath,
            ...requestLatencyFields(run.timing)
          });
        }
        this.send({
          type: WS_EVENTS.LLM_DELTA,
          requestId,
          delta: chunk.delta
        });

        if (run.controller.signal.aborted) break;
        if (!this.providers.tts || speechFailed) continue;
        const ready = takeReadyTtsSegments(pendingTtsText + chunk.delta, this.config);
        pendingTtsText = ready.remainder;
        for (const segment of ready.segments) {
          enqueueTtsSegment(segment, false);
        }
      }

      if (!run.interrupted && this.session.current === run) {
        if (run.text.trim()) {
          this.rememberTurn(userText, run.text);
        }
        this.sendLlmDone(run, "stop");
        if (!speechFailed && pendingTtsText.trim()) {
          enqueueTtsSegment(pendingTtsText, true);
        }
        await ttsQueue;
        if (
          run.interrupted ||
          run.controller.signal.aborted ||
          this.session.current !== run
        ) {
          return;
        }
        // Preserve the speech failure in request metrics even when the answer completed.
        if (speechFailed) {
          // Older browsers discard later deltas after either error. Deliver both after llm.done.
          if (!speechOnlyErrors) {
            this.send({
              type: "error",
              requestId,
              message: "Speech is unavailable for this reply. Read the text or try voice again next turn."
            });
            this.sendTtsEnd(run, "error");
          }
          this.finishRun(run, "error");
        } else {
          this.sendTtsEnd(run, "stop");
          this.finishRun(run, "done");
        }
      }
    } catch (error) {
      if (this.session.current !== run) return;
      run.controller.abort("llm error");
      this.config.logger.error("llm.failed", {
        sessionId: this.session.sessionId,
        requestId,
        error: toError(error).message
      });
      this.send({
        type: "error",
        requestId,
        message: error instanceof Error ? error.message : "Unknown LLM error"
      });
      this.sendLlmDone(run, "error");
      this.sendTtsEnd(run, "error");
      this.finishRun(run, "error");
    }
  }

  private rememberTurn(user: string, assistant: string): void {
    const history = this.session.history;
    history.push({ role: "user", content: user }, { role: "assistant", content: assistant });
    let chars = 0;
    for (let i = history.length - 2; i > 0; i -= 2) {
      chars += history[i].content.length + history[i + 1].content.length;
      if (chars > MAX_HISTORY_CHARS || history.length - i > MAX_HISTORY_TURNS * 2) {
        history.splice(1, i + 1);
        break;
      }
    }
  }

  private interruptCurrentRun(reason: string, requestId?: string): void {
    const run = this.session.current;
    if (!run || (requestId !== undefined && run.requestId !== requestId)) {
      return;
    }
    run.interrupted = true;
    run.controller.abort(reason);
    this.sendLlmDone(run, "interrupted");
    this.sendTtsEnd(run, "interrupted");
    this.finishRun(run, "interrupted");
  }

  private async streamTtsSegment(
    run: ActiveRun,
    text: string,
    isFinalSegment: boolean
  ): Promise<void> {
    const segmentText = text.trim();
    if (
      !this.providers.tts ||
      !segmentText ||
      run.interrupted ||
      run.controller.signal.aborted
    ) {
      return;
    }

    if (!run.ttsStarted) {
      run.ttsStarted = true;
      this.send({
        type: WS_EVENTS.TTS_START,
        requestId: run.requestId,
        voice: this.config.ttsVoice,
        format: this.config.ttsFormat,
        mimeType: mimeTypeForAudioFormat(this.config.ttsFormat)
      });
    }

    if (!this.isConnected()) return;
    run.stage = "tts_streaming";
    run.timing.ttsStartedAt ??= this.config.now();
    const segmentIndex = run.ttsSegmentIndex++;
    const audioParts: Buffer[] = [];
    let mimeType = mimeTypeForAudioFormat(this.config.ttsFormat);
    let bytes = 0;

    for await (const chunk of this.providers.tts.synthesize(
      {
        text: segmentText,
        voice: this.config.ttsVoice,
        format: this.config.ttsFormat
      },
      { signal: run.controller.signal }
    )) {
      if (run.interrupted || run.controller.signal.aborted) {
        return;
      }
      if (!chunk.audio.byteLength) continue;
      if (!isMetadata(chunk.mimeType)) throw new Error("TTS returned an invalid MIME type");
      bytes += chunk.audio.byteLength;
      if (bytes > MAX_AUDIO_BYTES) throw new Error("TTS segment is too large");
      mimeType = chunk.mimeType;
      audioParts.push(Buffer.from(chunk.audio));
    }

    if (!run.interrupted && !run.controller.signal.aborted) {
      if (!audioParts.length) throw new Error("TTS returned empty audio");
      this.sendTtsChunk(
        run,
        { audio: Buffer.concat(audioParts), mimeType },
        segmentIndex,
        isFinalSegment
      );
    }
  }

  private sendTtsChunk(
    run: ActiveRun,
    chunk: { audio: Uint8Array; mimeType: string },
    segmentIndex: number,
    isFinal: boolean
  ): void {
    if (run.timing.firstTtsChunkAt === undefined) {
      run.timing.firstTtsChunkAt = this.config.now();
      this.config.logger.info("latency.tts_first_chunk", {
        sessionId: this.session.sessionId,
        requestId: run.requestId,
        requestKind: run.timing.kind,
        sttPath: run.timing.sttPath,
        ...requestLatencyFields(run.timing)
      });
    }
    this.send({
      type: WS_EVENTS.TTS_CHUNK,
      requestId: run.requestId,
      sequence: run.ttsSequence++,
      chunk: Buffer.from(chunk.audio).toString("base64"),
      mimeType: chunk.mimeType,
      segmentIndex,
      isFinal
    });
  }

  private sendLlmDone(run: ActiveRun, reason: LlmDoneMessage["reason"]): void {
    if (run.llmDoneSent) {
      return;
    }
    run.llmDoneSent = true;
    this.send({
      type: WS_EVENTS.LLM_DONE,
      requestId: run.requestId,
      reason
    });
  }

  private sendTtsEnd(
    run: ActiveRun,
    reason: "stop" | "interrupted" | "error"
  ): void {
    if (run.ttsEnded || !run.ttsStarted) {
      return;
    }
    run.ttsEnded = true;
    this.send({
      type: WS_EVENTS.TTS_END,
      requestId: run.requestId,
      reason
    });
  }

  private finishRun(
    run: ActiveRun,
    stage: "done" | "interrupted" | "error"
  ): void {
    if (this.session.current !== run) return;
    run.stage = stage;
    this.session.current = undefined;
    this.config.logger.info("request.finished", {
      sessionId: this.session.sessionId,
      requestId: run.requestId,
      stage,
      requestKind: run.timing.kind,
      sttPath: run.timing.sttPath,
      requestTotalMs: elapsedMs(
        run.timing.requestStartedAt,
        this.config.now()
      ),
      ...requestLatencyFields(run.timing)
    });
  }

  private deleteAudioTurn(turn: ActiveAudioTurn, reason: string): void {
    this.abortTurnControllers(turn, reason);
    if (turn.streaming) this.stopStreaming(turn.streaming);
    turn.chunks.length = 0;
    if (this.session.audioTurn === turn) {
      this.session.audioTurn = undefined;
    }
    this.logAudioLatency(
      turn,
      turn.state === "done"
        ? "completed"
        : turn.state === "error"
          ? "error"
          : "interrupted"
    );
  }

  private logAudioLatency(
    turn: ActiveAudioTurn,
    outcome: "completed" | "interrupted" | "error"
  ): void {
    if (turn.latencyLogged) return;
    turn.latencyLogged = true;
    this.config.logger.info("latency.stt", {
      sessionId: this.session.sessionId,
      requestId: turn.requestId,
      requestKind: turn.timing.kind,
      sttPath: turn.timing.sttPath,
      outcome,
      ...requestLatencyFields(turn.timing)
    });
  }

  private cancelAudioTurn(requestId: string, reason: string): void {
    const turn = this.session.audioTurn;
    if (turn?.requestId !== requestId) {
      return;
    }
    this.deleteAudioTurn(turn, reason);
    this.config.logger.info("audio.cancelled", {
      sessionId: this.session.sessionId,
      requestId,
      reason
    });
  }

  private abortTurnControllers(turn: ActiveAudioTurn, reason: string): void {
    for (const controller of turn.controllers) {
      controller.abort(reason);
    }
    turn.controllers.clear();
    turn.partialInFlight = false;
  }

  private dispose(reason: string): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.config.logger.info("session.disconnected", {
      sessionId: this.session.sessionId,
      reason
    });
    this.interruptCurrentRun(reason);
    if (this.session.audioTurn) this.deleteAudioTurn(this.session.audioTurn, reason);
    this.session.history.length = 0;
    this.retiredAudioIds.clear();
  }

  private send(message: ServerMessage): void {
    if (this.isConnected()) {
      const payload = message.type === "error"
        ? { ...message, message: safeMessage(message.message).trim() || "Unknown gateway error" }
        : message;
      try {
        if (this.socket.bufferedAmount > MAX_WS_PAYLOAD) {
          throw new Error("WebSocket output buffer full");
        }
        this.socket.send(JSON.stringify(payload));
      } catch (error) {
        this.config.logger.warn("session.send_failed", { error });
        this.dispose("send failed");
        this.socket.terminate();
      }
    }
  }
}

function filenameForMimeType(mimeType: string): string {
  if (mimeType.includes("webm")) return "recording.webm";
  if (mimeType.includes("mp4")) return "recording.mp4";
  if (mimeType.includes("mpeg")) return "recording.mp3";
  if (mimeType.includes("wav")) return "recording.wav";
  return "recording.webm";
}

function mimeTypeForAudioFormat(format: string): string {
  switch (format) {
    case "aac":
      return "audio/aac";
    case "flac":
      return "audio/flac";
    case "opus":
      return "audio/ogg; codecs=opus";
    case "pcm":
      return "audio/pcm";
    case "wav":
      return "audio/wav";
    default:
      return "audio/mpeg";
  }
}

function normalizeAudioForBatchStt(
  mimeType: string,
  audio: Buffer
): { data: Buffer; mimeType: string } {
  if (!mimeType.toLowerCase().startsWith("audio/pcm")) {
    return { data: audio, mimeType };
  }

  const rateMatch = mimeType.match(/(?:^|;)\s*rate=(\d+)\s*(?:;|$)/i);
  if (!rateMatch && /;\s*rate/i.test(mimeType)) {
    throw new Error("Invalid PCM audio rate");
  }
  const sampleRate = Number.parseInt(rateMatch?.[1] ?? "24000", 10);
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 0x7fff_ffff) {
    throw new Error("PCM audio rate must be a positive integer");
  }
  if (audio.byteLength % 2 !== 0) {
    throw new Error("PCM16 audio must contain an even number of bytes");
  }

  return {
    data: pcm16MonoToWav(audio, sampleRate),
    mimeType: "audio/wav"
  };
}

export function pcm16MonoToWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(typeof value === "string" ? value : "Unknown provider error");
}

function requestLatencyFields(timing: RequestTiming): Record<string, number> {
  return compactDurations({
    sttFirstPartialMs: elapsedMs(
      timing.speechStartedAt,
      timing.firstPartialAt
    ),
    sttFinalMs: elapsedMs(timing.speechEndedAt, timing.finalTranscriptAt),
    sttTotalMs: elapsedMs(timing.speechStartedAt, timing.finalTranscriptAt),
    llmFirstDeltaMs: elapsedMs(timing.llmStartedAt, timing.firstLlmDeltaAt),
    inputReadyToFirstLlmMs: elapsedMs(
      timing.finalTranscriptAt ?? timing.requestStartedAt,
      timing.firstLlmDeltaAt
    ),
    ttsFirstChunkMs: elapsedMs(timing.ttsStartedAt, timing.firstTtsChunkAt),
    llmFirstToTtsFirstChunkMs: elapsedMs(
      timing.firstLlmDeltaAt,
      timing.firstTtsChunkAt
    ),
    speechEndToFirstTtsChunkMs: elapsedMs(
      timing.speechEndedAt,
      timing.firstTtsChunkAt
    )
  });
}

function elapsedMs(
  start: number | undefined,
  end: number | undefined
): number | undefined {
  if (start === undefined || end === undefined || end < start) return undefined;
  return Math.round(end - start);
}

function compactDurations(
  fields: Record<string, number | undefined>
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(fields).filter(
      (entry): entry is [string, number] => entry[1] !== undefined
    )
  );
}

function takeReadyTtsSegments(
  text: string,
  config: Pick<GatewayConfig, "ttsSegmentMinLength" | "ttsSegmentMaxLength">
): { segments: string[]; remainder: string } {
  const segments: string[] = [];
  let remainder = text;
  const maxLength = Math.max(1, Math.floor(config.ttsSegmentMaxLength));

  while (remainder.length >= config.ttsSegmentMinLength) {
    const boundary = findSegmentBoundary(remainder, config.ttsSegmentMinLength, maxLength);
    const splitAt =
      boundary >= config.ttsSegmentMinLength
        ? boundary
        : remainder.length >= maxLength
          ? findSafeForcedSplit(remainder, maxLength)
          : -1;
    if (splitAt <= 0) {
      break;
    }
    segments.push(remainder.slice(0, splitAt).trim());
    remainder = remainder.slice(splitAt).trimStart();
  }

  return { segments: segments.filter(Boolean), remainder };
}

function findSegmentBoundary(
  text: string,
  minLength: number,
  maxLength: number
): number {
  const boundaryPattern = /[.!?。！？；;，,]\s*/g;
  const window = text.slice(0, maxLength);
  let match: RegExpExecArray | null;
  let lastBoundary = -1;
  while ((match = boundaryPattern.exec(window)) !== null) {
    // The punctuation itself must be inside the allowed window. Whitespace
    // following it can be clipped to the limit and trimmed normally.
    const boundary = match.index + match[0].length;
    if (boundary >= minLength) {
      lastBoundary = boundary;
    }
    if (boundary === maxLength) break;
  }
  return lastBoundary;
}

function findSafeForcedSplit(text: string, maxLength: number): number {
  const previous = text.charCodeAt(maxLength - 1);
  const next = text.charCodeAt(maxLength);
  const previousIsHigh = previous >= 0xd800 && previous <= 0xdbff;
  const nextIsLow = next >= 0xdc00 && next <= 0xdfff;
  if (previousIsHigh && (nextIsLow || maxLength === text.length)) {
    // A high surrogate at the end of a streamed delta may still be awaiting
    // its low surrogate. Retain it with the remainder, even at the limit.
    if (maxLength > 1) return maxLength - 1;
    // A one-unit limit cannot contain a surrogate pair: keep the complete
    // code point instead of looping forever or emitting malformed text.
    return nextIsLow ? 2 : 0;
  }
  return maxLength;
}

function validateConfig(config: GatewayConfig): void {
  if (!isMetadata(config.ttsFormat)) {
    throw new Error("ttsFormat must be nonblank and at most 256 characters");
  }
  if (config.ttsVoice !== undefined && !isMetadata(config.ttsVoice)) {
    throw new Error("ttsVoice must be nonblank and at most 256 characters");
  }
  const positiveValues: Array<[string, number]> = [
    ["maxAudioTurnBytes", config.maxAudioTurnBytes],
    ["livePartialInitialIntervalMs", config.livePartialInitialIntervalMs],
    ["livePartialLongTurnIntervalMs", config.livePartialLongTurnIntervalMs],
    ["livePartialLongTurnAfterMs", config.livePartialLongTurnAfterMs],
    ["streamingSttFinalTimeoutMs", config.streamingSttFinalTimeoutMs],
    ["ttsSegmentMinLength", config.ttsSegmentMinLength],
    ["ttsSegmentMaxLength", config.ttsSegmentMaxLength]
  ];
  for (const [name, value] of positiveValues) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new Error(`${name} must be a positive integer up to 2147483647`);
    }
  }
  if (config.maxAudioTurnBytes > MAX_AUDIO_BYTES) {
    throw new Error("maxAudioTurnBytes exceeds the protocol limit");
  }
  if (config.ttsSegmentMaxLength < config.ttsSegmentMinLength) {
    throw new Error("ttsSegmentMaxLength must be at least ttsSegmentMinLength");
  }
}

function listenHttpServer(
  server: HttpServer,
  port: number,
  host?: string
): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function closeHttpServer(server: HttpServer): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
