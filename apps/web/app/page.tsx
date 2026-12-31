"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  WS_EVENTS,
  createRequestId,
  parseServerMessage,
  type ServerMessage
} from "@open-gpt-live/protocol";
import {
  appendPreRollFrame,
  LIVE_PCM_MIME_TYPE,
  LIVE_PCM_SAMPLE_RATE,
  Pcm16FrameBuffer,
  StreamingPcm16Resampler
} from "../lib/audio-pcm";
import { resolveVadConfig } from "../lib/live-config";
import {
  INITIAL_RECONNECT_FEEDBACK,
  handleSessionStart as applySessionStartFeedback,
  handleSocketClose as applySocketCloseFeedback,
  handleSocketOpen as applySocketOpenFeedback
} from "../lib/reconnect-state";
import {
  AdaptiveVadEngine,
  type SpeechDetector,
  type VadSnapshot
} from "../lib/vad-engine";
import {
  beginLatencyRequest,
  markLatency,
  settleLatencyRequest,
  type LatencyRegistry,
  type LatencyRequestKind,
  type LatencyRequestStatus,
  type LatencySnapshot
} from "../lib/latency-metrics";
import {
  beginRequest,
  canAcceptRequestEvent,
  cancelActiveRequests,
  settleRequest,
  transitionRequest,
  type RequestLifecycleRegistry
} from "../lib/request-lifecycle";
import { createPttSendQueue } from "../lib/ptt-send-queue";
import { sendRaw, sendTextTurn } from "../lib/send-text-turn";
import { retryBlockedPlayback, startPlayback } from "../lib/blocked-playback";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  requestId: string;
  source?: "text" | "audio";
  transient?: boolean;
}

interface QueuedAudioChunk {
  sequence: number;
  bytes: Uint8Array;
  mimeType: string;
}

interface PlaybackQueue {
  requestId: string;
  chunks: Map<number, QueuedAudioChunk>;
  nextSequence: number;
  ended: boolean;
  playing: boolean;
}

interface BlockedPlayback {
  requestId: string;
  sequence: number;
  audio: HTMLAudioElement;
  objectUrl: string;
}

interface PushToTalkRecording {
  requestId: string;
  recorder: MediaRecorder;
  stream: MediaStream;
  mimeType: string;
  sends: ReturnType<typeof createPttSendQueue>;
  cancelled: boolean;
  finalizing: boolean;
}

interface LivePcmFrame {
  samples: Int16Array;
  durationMs: number;
}

interface LivePcmTurn {
  requestId: string;
  sequence: number;
  startedAt: number;
  cancelled: boolean;
}

interface VadWorkletFrame {
  rms?: number;
  pcm?: ArrayBuffer;
  sampleRate?: number;
}

type ConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

const isLocalDemo =
  process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_LOCAL_DEMO === "1";
const gatewayUrl = isLocalDemo
  ? "ws://127.0.0.1:8799"
  : (process.env.NEXT_PUBLIC_GATEWAY_WS_URL ?? "ws://localhost:8787");

const vadConfig = resolveVadConfig({
  adaptiveEnabled: process.env.NEXT_PUBLIC_VAD_ADAPTIVE_ENABLED,
  calibrationMs: process.env.NEXT_PUBLIC_VAD_CALIBRATION_MS,
  noiseFloorSmoothing: process.env.NEXT_PUBLIC_VAD_NOISE_FLOOR_SMOOTHING,
  speechNoiseMultiplier:
    process.env.NEXT_PUBLIC_VAD_SPEECH_NOISE_MULTIPLIER,
  silenceNoiseMultiplier:
    process.env.NEXT_PUBLIC_VAD_SILENCE_NOISE_MULTIPLIER,
  dynamicSpeechMin: process.env.NEXT_PUBLIC_VAD_DYNAMIC_SPEECH_MIN,
  dynamicSpeechMax: process.env.NEXT_PUBLIC_VAD_DYNAMIC_SPEECH_MAX,
  dynamicSilenceMin: process.env.NEXT_PUBLIC_VAD_DYNAMIC_SILENCE_MIN,
  dynamicSilenceMax: process.env.NEXT_PUBLIC_VAD_DYNAMIC_SILENCE_MAX,
  speechThreshold: process.env.NEXT_PUBLIC_VAD_SPEECH_THRESHOLD,
  silenceThreshold: process.env.NEXT_PUBLIC_VAD_SILENCE_THRESHOLD,
  startDebounceMs: process.env.NEXT_PUBLIC_VAD_START_DEBOUNCE_MS,
  minimumSpeechMs: process.env.NEXT_PUBLIC_VAD_MIN_SPEECH_MS,
  hangoverMs: process.env.NEXT_PUBLIC_VAD_HANGOVER_MS,
  maxTurnMs: process.env.NEXT_PUBLIC_VAD_MAX_TURN_MS,
  preRollMs: process.env.NEXT_PUBLIC_VAD_PRE_ROLL_MS,
  playbackThresholdMultiplier:
    process.env.NEXT_PUBLIC_VAD_PLAYBACK_THRESHOLD_MULTIPLIER,
  playbackSuppressAfterEndMs:
    process.env.NEXT_PUBLIC_VAD_PLAYBACK_SUPPRESS_AFTER_END_MS
});

// MediaRecorder is retained for push-to-talk; live mode sends PCM from the worklet.
const recorderTimesliceMs = 250;
const reconnectBaseDelayMs = 500;
const reconnectMaximumDelayMs = 8_000;
const noSignalTimeoutMs = 4_000;
const textSendFailure = "The message was not sent because the gateway disconnected.";
const speechFailure = "Speech is unavailable for this reply. Read the text or try voice again next turn.";
const noSignalMessage =
  "No microphone signal. Live Mode stopped. Check the input device, unmute it or raise the input level.";

export default function Home() {
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const reconnectButtonRef = useRef<HTMLButtonElement | null>(null);
  const reconnectFeedbackRef = useRef(INITIAL_RECONNECT_FEEDBACK);
  const pttRecordingRef = useRef<PushToTalkRecording | null>(null);
  const pttHoldRef = useRef<number | "keyboard" | null>(null);
  const pttPermissionPendingRef = useRef(false);
  const pttStartCancelledRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const liveModeGenerationRef = useRef(0);
  const livePcmTurnRef = useRef<LivePcmTurn | null>(null);
  const preRollFramesRef = useRef<LivePcmFrame[]>([]);
  const requestLifecyclesRef = useRef<RequestLifecycleRegistry>(new Map());
  const latencyRegistryRef = useRef<LatencyRegistry>(new Map());
  const activeRequestIdRef = useRef<string | null>(null);
  const playbackQueuesRef = useRef<Map<string, PlaybackQueue>>(new Map());
  const ignoredPlaybackRequestsRef = useRef<Set<string>>(new Set());
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  const currentAudioObjectUrlRef = useRef<string | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const blockedPlaybackRef = useRef<BlockedPlayback | null>(null);
  const playbackVadSuppressedUntilRef = useRef(0);
  const audioContextRef = useRef<AudioContext | null>(null);
  const vadSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const vadWorkletNodeRef = useRef<AudioWorkletNode | null>(null);
  const vadScriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const vadMuteGainRef = useRef<GainNode | null>(null);
  const fallbackResamplerRef = useRef<StreamingPcm16Resampler | null>(null);
  const fallbackFrameBufferRef = useRef<Pcm16FrameBuffer | null>(null);
  const speechDetectorRef = useRef<SpeechDetector | null>(null);
  const lastVadUiUpdateAtRef = useRef(0);
  const lastSignalAtRef = useRef(0);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const liveModeRef = useRef(false);
  const liveStartingRef = useRef(false);
  const livePermissionPendingRef = useRef(false);
  const liveListeningRef = useRef(false);
  const [liveStarting, setLiveStarting] = useState(false);
  const [pttPermissionPending, setPttPermissionPending] = useState(false);
  const [pttHeld, setPttHeld] = useState(false);
  const [livePermissionPending, setLivePermissionPending] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connectionStatus, setConnectionStatus] =
    useState<ConnectionStatus>("connecting");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [liveMode, setLiveMode] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingStatus, setRecordingStatus] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);
  const [connectionNotice, setConnectionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualPlaybackRequestId, setManualPlaybackRequestId] = useState<
    string | null
  >(null);
  const [latencySnapshot, setLatencySnapshot] =
    useState<LatencySnapshot | null>(null);
  const [vadSnapshot, setVadSnapshot] = useState<VadSnapshot | null>(null);

  if (!speechDetectorRef.current) {
    speechDetectorRef.current = new AdaptiveVadEngine(vadConfig);
  }

  const canSend = useMemo(
    () => connected && input.trim().length > 0 && !activeRequestId,
    [activeRequestId, connected, input]
  );

  useEffect(() => {
    let disposed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer !== null) {
        return;
      }

      const delay = Math.min(
        reconnectMaximumDelayMs,
        reconnectBaseDelayMs * 2 ** reconnectAttempt
      );
      reconnectAttempt += 1;
      setConnectionStatus("reconnecting");
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (disposed) {
        return;
      }

      const currentSocket = socketRef.current;
      if (
        currentSocket &&
        (currentSocket.readyState === WebSocket.CONNECTING ||
          currentSocket.readyState === WebSocket.OPEN)
      ) {
        return;
      }

      setConnectionStatus(reconnectAttempt > 0 ? "reconnecting" : "connecting");

      let socket: WebSocket;
      try {
        socket = new WebSocket(gatewayUrl);
      } catch {
        setConnected(false);
        setConnectionStatus("disconnected");
        setError("Could not connect to the gateway. Retrying automatically...");
        scheduleReconnect();
        return;
      }
      socketRef.current = socket;

      socket.addEventListener("open", () => {
        if (disposed || socketRef.current !== socket) {
          socket.close();
          return;
        }
        const restoredConnection = reconnectAttempt > 0;
        // Check focus before the connected render removes the button.
        const reconnectButton = reconnectButtonRef.current;
        if (restoredConnection && reconnectButton && reconnectButton.ownerDocument.activeElement === reconnectButton) {
          textInputRef.current?.focus();
        }
        reconnectAttempt = 0;
        setConnected(true);
        setConnectionStatus("connected");
        const nextFeedback = applySocketOpenFeedback(
          reconnectFeedbackRef.current,
          restoredConnection
        );
        reconnectFeedbackRef.current = nextFeedback;
        setConnectionNotice(nextFeedback.notice);
        setError(nextFeedback.error);
      });

      socket.addEventListener("close", () => {
        if (disposed || socketRef.current !== socket) {
          return;
        }

        socketRef.current = null;
        setConnected(false);
        setSessionId(null);
        setConnectionStatus("disconnected");
        cancelRequestsAfterDisconnect();
        const nextFeedback = applySocketCloseFeedback();
        reconnectFeedbackRef.current = nextFeedback;
        setConnectionNotice(nextFeedback.notice);
        setError(nextFeedback.error);
        scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        if (socketRef.current === socket) {
          setError("Gateway connection failed. Waiting to reconnect...");
        }
      });

      socket.addEventListener("message", (event) => {
        if (disposed || socketRef.current !== socket) {
          return;
        }

        try {
          const result = parseServerMessage(JSON.parse(event.data as string));
          if (!result.success) {
            setError(`Received an invalid gateway message: ${result.error}`);
            return;
          }
          handleServerMessage(result.data);
        } catch {
          setError("Received an invalid gateway message.");
        }
      });
    };

    reconnectNowRef.current = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      connect();
    };

    connect();

    return () => {
      disposed = true;
      reconnectNowRef.current = null;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      cleanupAllPlayback(false);
      cleanupLiveMode(false, false);
      cancelPushToTalkRecording(false);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!liveMode || vadSnapshot?.state !== "calibrating") return;
    const generation = liveModeGenerationRef.current;
    // Some devices send only zeroes. Others send no frames at all, so the
    // deadline must run independently of the AudioWorklet callback.
    const timer = window.setInterval(() => {
      if (
        generation !== liveModeGenerationRef.current ||
        speechDetectorRef.current?.getSnapshot().state !== "calibrating" ||
        performance.now() - lastSignalAtRef.current < noSignalTimeoutMs
      ) return;
      cleanupLiveMode(false);
      setMicError(noSignalMessage);
    }, 250);
    return () => window.clearInterval(timer);
  }, [liveMode, vadSnapshot?.state]);

  function handleServerMessage(message: ServerMessage): void {
    if (message.type === WS_EVENTS.SESSION_START) {
      if (message.speechOnlyErrors && socketRef.current) {
        sendRaw(socketRef.current, { type: WS_EVENTS.SESSION_START, speechOnlyErrors: true });
      }
      setSessionId(message.sessionId);
      const nextFeedback = applySessionStartFeedback(
        reconnectFeedbackRef.current
      );
      reconnectFeedbackRef.current = nextFeedback;
      setConnectionNotice(nextFeedback.notice);
      setError(nextFeedback.error);
      return;
    }

    if (message.type === WS_EVENTS.LLM_DELTA) {
      if (
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId, [
          "responding",
          "playing"
        ])
      ) {
        return;
      }
      markRequestLatency(message.requestId, "firstLlmDeltaAt");
      setMessages((current) =>
        current.map((item) =>
          item.requestId === message.requestId && item.role === "assistant"
            ? { ...item, content: item.content + message.delta }
            : item
        )
      );
      return;
    }

    if (message.type === WS_EVENTS.TRANSCRIPT_PARTIAL) {
      if (
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId, [
          "recording",
          "finalizing",
          "transcribing"
        ])
      ) {
        return;
      }
      markRequestLatency(message.requestId, "firstPartialAt");
      setRecordingStatus("Listening...");
      setMessages((current) => {
        const existing = current.find(
          (item) => item.requestId === message.requestId && item.role === "user"
        );
        if (existing) {
          return current.map((item) =>
            item.id === existing.id
              ? { ...item, content: message.text, transient: true }
              : item
          );
        }

        return [
          ...current,
          {
            id: createRequestId(),
            role: "user",
            content: message.text,
            requestId: message.requestId,
            source: "audio",
            transient: true
          }
        ];
      });
      return;
    }

    if (message.type === WS_EVENTS.TRANSCRIPT_FINAL) {
      if (
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId, [
          "recording",
          "finalizing",
          "transcribing"
        ])
      ) {
        return;
      }
      markRequestLatency(message.requestId, "finalTranscriptAt");
      transitionRequest(
        requestLifecyclesRef.current,
        message.requestId,
        "responding"
      );
      setRecordingStatus(null);
      setMessages((current) => {
        const hasUser = current.some(
          (item) => item.requestId === message.requestId && item.role === "user"
        );
        const hasAssistant = current.some(
          (item) =>
            item.requestId === message.requestId && item.role === "assistant"
        );
        const next = hasUser
          ? current.map((item) =>
              item.requestId === message.requestId && item.role === "user"
                ? { ...item, content: message.text, transient: false }
                : item
            )
          : [
              ...current,
              {
                id: createRequestId(),
                role: "user" as const,
                content: message.text,
                requestId: message.requestId,
                source: "audio" as const
              }
            ];

        return hasAssistant
          ? next
          : [
              ...next,
              {
                id: createRequestId(),
                role: "assistant",
                content: "",
                requestId: message.requestId
              }
            ];
      });
      return;
    }

    if (message.type === WS_EVENTS.LLM_DONE) {
      if (
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId)
      ) {
        return;
      }
      if (message.reason === "interrupted" || message.reason === "error") {
        cancelRequest(
          message.requestId,
          message.reason === "error" ? "error" : "interrupted"
        );
      } else if (ignoredPlaybackRequestsRef.current.has(message.requestId)) {
        completeRequest(message.requestId);
      } else {
        const request = requestLifecyclesRef.current.get(message.requestId);
        if (request) request.textDone = true;
        window.setTimeout(() => {
          if (
            canAcceptRequestEvent(
              requestLifecyclesRef.current,
              message.requestId
            ) &&
            !playbackQueuesRef.current.has(message.requestId)
          ) {
            completeRequest(message.requestId);
          }
        }, 250);
      }
      return;
    }

    if (message.type === WS_EVENTS.TTS_START) {
      if (
        ignoredPlaybackRequestsRef.current.has(message.requestId) ||
        !transitionRequest(
          requestLifecyclesRef.current,
          message.requestId,
          "playing"
        )
      ) {
        return;
      }
      setCurrentRequest(message.requestId);
      playbackQueuesRef.current.set(message.requestId, {
        requestId: message.requestId,
        chunks: new Map(),
        nextSequence: 0,
        ended: false,
        playing: false
      });
      return;
    }

    if (message.type === WS_EVENTS.TTS_CHUNK) {
      if (
        ignoredPlaybackRequestsRef.current.has(message.requestId) ||
        !canAcceptRequestEvent(
          requestLifecyclesRef.current,
          message.requestId,
          ["playing"]
        )
      ) {
        return;
      }

      const queue = getOrCreatePlaybackQueue(message.requestId);
      queue.chunks.set(message.sequence, {
        sequence: message.sequence,
        bytes: base64ToUint8Array(message.chunk),
        mimeType: message.mimeType
      });
      void drainPlaybackQueue(message.requestId);
      return;
    }

    if (message.type === WS_EVENTS.TTS_END) {
      if (
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId)
      ) {
        return;
      }
      if (ignoredPlaybackRequestsRef.current.has(message.requestId)) return;
      if (message.reason === "error") {
        // Speech can fail on either side of llm.done. Only discard playback.
        ignorePlaybackRequest(message.requestId);
        setError(speechFailure);
        if (requestLifecyclesRef.current.get(message.requestId)?.textDone) {
          completeRequest(message.requestId);
        } else {
          transitionRequest(requestLifecyclesRef.current, message.requestId, "responding");
        }
        return;
      }
      const queue = playbackQueuesRef.current.get(message.requestId);
      if (queue) {
        queue.ended = true;
      }
      if (message.reason === "interrupted") {
        cancelRequest(message.requestId, "interrupted");
      } else if (!queue) {
        completeRequest(message.requestId);
      } else {
        void drainPlaybackQueue(message.requestId);
      }
      return;
    }

    if (message.type === "error") {
      if (
        message.requestId &&
        !canAcceptRequestEvent(requestLifecyclesRef.current, message.requestId)
      ) {
        return;
      }
      setError(message.message);
      if (message.requestId) {
        cancelRequest(message.requestId, "error");
      }
    }
  }

  function sendMessage(): void {
    const text = input.trim();
    const socket = socketRef.current;
    if (!socket || !canSend || !text) {
      return;
    }

    const requestId = createRequestId();
    const sent = sendTextTurn(socket, requestId, text, () => {
      beginRequestLatency(requestId, "text");
      beginRequest(requestLifecyclesRef.current, requestId, "responding");
      setError(null);
      setInput("");
      setCurrentRequest(requestId);
      setMessages((current) => [
        ...current,
        {
          id: createRequestId(),
          role: "user",
          content: text,
          requestId,
          source: "text"
        },
        {
          id: createRequestId(),
          role: "assistant",
          content: "",
          requestId
        }
      ]);
    });
    if (!sent) {
      setError(textSendFailure);
      textInputRef.current?.focus();
    }
  }

  function beginPushToTalkHold(source: number | "keyboard"): void {
    // A released hold may still be waiting for the permission promise to
    // settle. Don't let a new hold reset that attempt's cancellation.
    if (
      livePermissionPendingRef.current ||
      pttHoldRef.current !== null ||
      pttPermissionPendingRef.current ||
      liveStartingRef.current ||
      liveModeRef.current ||
      activeRequestIdRef.current ||
      pttRecordingRef.current
    ) return;
    pttHoldRef.current = source;
    setPttHeld(true);
    void startRecording();
  }

  function endPushToTalkHold(source: number | "keyboard"): void {
    if (pttHoldRef.current !== source) return;
    pttHoldRef.current = null;
    setPttHeld(false);
    stopRecording();
  }

  async function startRecording(): Promise<void> {
    const socket = socketRef.current;
    let requestedStream: MediaStream | null = null;
    let recordingRequestId: string | undefined;
    if (!socket || !connected || activeRequestId || recording) {
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setMicError("This browser does not support microphone recording.");
      return;
    }

    try {
      pttPermissionPendingRef.current = true;
      setPttPermissionPending(true);
      pttStartCancelledRef.current = false;
      setError(null);
      setMicError(null);
      setRecordingStatus("Requesting microphone permission...");

      const stream = await getAudioInputStream();
      requestedStream = stream;
      if (
        pttStartCancelledRef.current ||
        activeRequestIdRef.current ||
        socketRef.current !== socket ||
        socket.readyState !== WebSocket.OPEN
      ) {
        stream.getTracks().forEach((track) => track.stop());
        setRecordingStatus(null);
        return;
      }

      const mimeType = selectAudioMimeType();
      const requestId = createRequestId();
      const recorder = new MediaRecorder(
        stream,
        mimeType ? { mimeType } : undefined
      );
      const context: PushToTalkRecording = {
        requestId,
        recorder,
        stream,
        mimeType: recorder.mimeType || mimeType,
        sends: createPttSendQueue((sequence, chunk) => sendPttChunk(context, sequence, chunk)),
        cancelled: false,
        finalizing: false
      };

      pttRecordingRef.current = context;
      requestedStream = null;
      beginRequestLatency(requestId, "ptt");
      beginRequest(requestLifecyclesRef.current, requestId, "recording");
      setCurrentRequest(requestId);
      recordingRequestId = requestId;
      setRecording(true);
      setRecordingStatus("Recording...");

      recorder.addEventListener("dataavailable", (event) => {
        if (
          context.cancelled ||
          pttRecordingRef.current !== context ||
          event.data.size === 0
        ) {
          return;
        }

        // A browser-selected format may only be known once recording starts.
        context.mimeType ||= event.data.type || recorder.mimeType || "audio/webm";
        context.sends.enqueue(blobToBase64(event.data));
      });

      recorder.addEventListener("error", () => {
        failAudioSend(requestId, "Could not record audio.");
      });
      recorder.addEventListener("stop", () => {
        void finalizePushToTalkRecording(context);
      }, { once: true });
      recorder.addEventListener(
        "start",
        () => markRequestLatency(requestId, "speechStartedAt"),
        { once: true }
      );

      recorder.start(recorderTimesliceMs);
    } catch (reason) {
      requestedStream?.getTracks().forEach((track) => track.stop());
      cancelPushToTalkRecording();
      setMicError(
        reason instanceof DOMException && reason.name === "NotAllowedError"
          ? "Microphone permission was denied. Text input is still available."
          : "Could not start microphone recording. Text input is still available."
      );
      setRecordingStatus(null);
      // Permission can fail after a released hold has allowed a newer text turn.
      if (recordingRequestId) clearCurrentRequest(recordingRequestId);
    } finally {
      // Disconnect can preserve the hold until permission settles. Once the
      // cancelled acquisition ends, the disabled button may miss its release.
      if (pttStartCancelledRef.current) {
        pttHoldRef.current = null;
        setPttHeld(false);
      }
      pttPermissionPendingRef.current = false;
      setPttPermissionPending(false);
    }
  }

  function stopRecording(): void {
    if (pttPermissionPendingRef.current) {
      pttStartCancelledRef.current = true;
      setRecordingStatus(null);
      return;
    }

    const context = pttRecordingRef.current;
    if (!context || context.recorder.state === "inactive" || context.finalizing) {
      return;
    }

    context.finalizing = true;
    markRequestLatency(context.requestId, "speechEndedAt");
    transitionRequest(
      requestLifecyclesRef.current,
      context.requestId,
      "finalizing"
    );
    setRecording(false);
    setRecordingStatus("Transcribing...");
    context.recorder.stop();
  }

  function sendPttChunk(
    context: PushToTalkRecording,
    sequence: number,
    chunk?: string
  ): boolean {
    const socket = socketRef.current;
    if (
      context.cancelled ||
      !socket ||
      !canAcceptRequestEvent(requestLifecyclesRef.current, context.requestId)
    ) {
      return false;
    }

    if (!sendRaw(socket, {
      type: WS_EVENTS.AUDIO_CHUNK,
      requestId: context.requestId,
      chunk,
      mimeType: context.mimeType || "audio/webm",
      sequence,
      turnMode: "ptt",
      isFinal: chunk === undefined
    })) {
      throw new Error("gateway disconnected");
    }
    return true;
  }

  async function finalizePushToTalkRecording(
    context: PushToTalkRecording
  ): Promise<void> {
    if (context.cancelled || pttRecordingRef.current !== context) return;
    // All dataavailable events precede stop. Encoding only needs the blobs.
    cleanupPushToTalkRecording(context);
    try {
      if (!(await context.sends.finish())) return;

      transitionRequest(
        requestLifecyclesRef.current,
        context.requestId,
        "transcribing"
      );
    } catch {
      failAudioSend(context.requestId, "Could not send recorded audio.");
    }
  }

  function failAudioSend(requestId: string, message: string): void {
    if (!canAcceptRequestEvent(requestLifecyclesRef.current, requestId)) return;
    cancelRequest(requestId, "error");
    setError(message);
    if (socketRef.current) {
      sendRaw(socketRef.current, { type: WS_EVENTS.INTERRUPT, requestId, reason: "recording failed" });
    }
  }

  function cancelPushToTalkRecording(updateUi = true, preservePendingHold = false): void {
    // A pending hold must still receive its release event across disconnect.
    if (!preservePendingHold || !pttPermissionPendingRef.current) {
      pttHoldRef.current = null;
      if (updateUi) setPttHeld(false);
    }
    pttStartCancelledRef.current = true;
    const context = pttRecordingRef.current;
    if (!context) {
      return;
    }

    context.cancelled = true;
    settleRequest(
      requestLifecyclesRef.current,
      context.requestId,
      "cancelled"
    );
    settleRequestLatency(context.requestId, "interrupted");
    if (context.recorder.state !== "inactive") {
      context.recorder.stop();
    }
    cleanupPushToTalkRecording(context, updateUi);
  }

  function cleanupPushToTalkRecording(
    context: PushToTalkRecording,
    updateUi = true
  ): void {
    if (pttRecordingRef.current !== context) return;
    pttRecordingRef.current = null;
    pttHoldRef.current = null;
    context.stream.getTracks().forEach((track) => track.stop());
    if (updateUi) setRecording(false);
  }

  function stopResponse(): void {
    const socket = socketRef.current;
    const requestId = activeRequestIdRef.current;
    if (!requestId) {
      return;
    }

    if (livePcmTurnRef.current?.requestId === requestId) {
      cancelLivePcmTurn(true);
    } else {
      cancelRequest(requestId);
    }
    setRecordingStatus(null);
    if (socket) {
      sendRaw(socket, {
        type: WS_EVENTS.INTERRUPT,
        requestId,
        reason: "user clicked stop"
      });
    }
  }

  async function toggleLiveMode(): Promise<void> {
    if (liveModeRef.current) {
      cleanupLiveMode(true);
      return;
    }
    if (liveStartingRef.current || livePermissionPendingRef.current ||
        pttPermissionPendingRef.current || pttRecordingRef.current) {
      return;
    }

    if (!connected || !navigator.mediaDevices?.getUserMedia) {
      setMicError("This browser does not support microphone recording.");
      return;
    }

    liveStartingRef.current = true;
    setLiveStarting(true);
    const generation = ++liveModeGenerationRef.current;
    try {
      setError(null);
      setMicError(null);
      setRecordingStatus("Starting live mode...");
      livePermissionPendingRef.current = true;
      setLivePermissionPending(true);
      const stream = await getAudioInputStream().finally(() => {
        livePermissionPendingRef.current = false;
        setLivePermissionPending(false);
      });
      if (
        generation !== liveModeGenerationRef.current ||
        !socketRef.current ||
        socketRef.current.readyState !== WebSocket.OPEN
      ) {
        stream.getTracks().forEach((track) => track.stop());
        if (generation === liveModeGenerationRef.current) setRecordingStatus(null);
        return;
      }
      streamRef.current = stream;
      liveModeRef.current = true;
      liveListeningRef.current = true;
      const resetAt = performance.now();
      const resetSnapshot = speechDetectorRef.current?.reset(resetAt) ?? null;
      lastVadUiUpdateAtRef.current = resetAt;
      lastSignalAtRef.current = resetAt;
      setVadSnapshot(resetSnapshot);
      setLiveMode(true);
      await setupVadPipeline(stream);
      if (generation !== liveModeGenerationRef.current) return;
      setRecordingStatus(
        speechDetectorRef.current?.getSnapshot().state === "calibrating"
          ? "Live mode calibrating ambient noise..."
          : "Live mode listening..."
      );
    } catch {
      if (generation !== liveModeGenerationRef.current) return;
      cleanupLiveMode(false);
      setMicError("Could not start live mode. Text input is still available.");
    } finally {
      if (generation === liveModeGenerationRef.current) {
        liveStartingRef.current = false;
        setLiveStarting(false);
      }
    }
  }

  async function setupVadPipeline(stream: MediaStream): Promise<void> {
    cleanupVadPipeline();
    const AudioContextConstructor =
      window.AudioContext ||
      (window as typeof window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    const audioContext = new AudioContextConstructor();
    const source = audioContext.createMediaStreamSource(stream);
    const muteGain = audioContext.createGain();
    muteGain.gain.value = 0;

    audioContextRef.current = audioContext;
    vadSourceRef.current = source;
    vadMuteGainRef.current = muteGain;

    try {
      await audioContext.audioWorklet.addModule("/vad-worklet.js");
      if (!liveModeRef.current || streamRef.current !== stream) {
        throw new Error("live mode stopped while audio worklet was loading");
      }
      const node = new AudioWorkletNode(audioContext, "open-gpt-live-vad");
      node.port.onmessage = (event: MessageEvent<VadWorkletFrame>) => {
        if (
          streamRef.current === stream &&
          typeof event.data.rms === "number" &&
          event.data.pcm instanceof ArrayBuffer &&
          event.data.sampleRate === LIVE_PCM_SAMPLE_RATE
        ) {
          handleVadFrame(event.data.rms, new Int16Array(event.data.pcm));
        }
      };
      source.connect(node);
      node.connect(muteGain);
      muteGain.connect(audioContext.destination);
      vadWorkletNodeRef.current = node;
    } catch {
      if (!liveModeRef.current || streamRef.current !== stream) {
        throw new Error("live mode stopped while audio worklet was loading");
      }
      const processor = audioContext.createScriptProcessor(2048, 1, 1);
      const resampler = new StreamingPcm16Resampler(audioContext.sampleRate);
      const frameBuffer = new Pcm16FrameBuffer();
      fallbackResamplerRef.current = resampler;
      fallbackFrameBufferRef.current = frameBuffer;
      processor.onaudioprocess = (event) => {
        if (streamRef.current !== stream) return;
        const input = event.inputBuffer.getChannelData(0);
        const resampled = resampler.push(input);
        for (const frame of frameBuffer.push(resampled)) {
          handleVadFrame(calculatePcm16Rms(frame), frame);
        }
      };
      source.connect(processor);
      processor.connect(muteGain);
      muteGain.connect(audioContext.destination);
      vadScriptProcessorRef.current = processor;
    }

    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
  }

  function handleVadFrame(rms: number, samples: Int16Array): void {
    if (!liveModeRef.current || !liveListeningRef.current) {
      return;
    }

    const now = performance.now();
    if (Number.isFinite(rms) && rms > 0) lastSignalAtRef.current = now;
    const detector = speechDetectorRef.current;
    if (!detector) {
      return;
    }
    const frame: LivePcmFrame = {
      samples,
      durationMs: (samples.length / LIVE_PCM_SAMPLE_RATE) * 1_000
    };
    if (detector.isTurnActive()) {
      sendLivePcmFrame(frame);
    } else {
      appendPreRollFrame(preRollFramesRef.current, frame, vadConfig.preRollMs);
    }

    const playbackActive = isPlaybackActive();
    const wasCalibrating = detector.getSnapshot().state === "calibrating";
    const result = detector.processFrame({
      rms,
      durationMs: frame.durationMs,
      now,
      playbackActive,
      suppressStartsUntil: playbackVadSuppressedUntilRef.current
    });
    const calibrated = wasCalibrating && result.snapshot.state !== "calibrating";
    if (calibrated || result.event || now - lastVadUiUpdateAtRef.current >= 150) {
      lastVadUiUpdateAtRef.current = now;
      setVadSnapshot(result.snapshot);
    }

    if (calibrated) {
      setRecordingStatus("Live mode listening...");
    }

    if (result.event?.type === "speech_start") {
      startLiveSpeechTurn(rms, result.event.startedAt);
    } else if (result.event?.type === "speech_end") {
      endLiveSpeechTurn(
        result.event.reason === "max_duration" ? "manual" : "silence"
      );
    } else if (result.event?.type === "speech_cancel") {
      cancelLivePcmTurn(true);
      clearPreRoll();
      setRecordingStatus("Live mode listening (short sound ignored)...");
    }
  }

  function startLiveSpeechTurn(rms: number, detectedAt: number): void {
    const socket = socketRef.current;
    if (!socket || livePcmTurnRef.current) {
      speechDetectorRef.current?.cancelTurn(performance.now());
      return;
    }

    const interruptedRequestId =
      activeRequestIdRef.current ?? getActivePlaybackRequestId();
    if (interruptedRequestId) {
      cancelRequest(interruptedRequestId);
      sendRaw(socket, {
        type: WS_EVENTS.INTERRUPT,
        requestId: interruptedRequestId,
        reason: "live mode barge-in"
      });
    }

    const requestId = createRequestId();
    const turn: LivePcmTurn = {
      requestId,
      sequence: 0,
      startedAt: detectedAt,
      cancelled: false
    };
    livePcmTurnRef.current = turn;
    beginRequestLatency(requestId, "live", detectedAt);
    markRequestLatency(requestId, "speechStartedAt", detectedAt);
    beginRequest(requestLifecyclesRef.current, requestId, "recording");
    setCurrentRequest(requestId);
    setRecording(true);
    setRecordingStatus("Listening...");

    if (!sendRaw(socket, {
      type: WS_EVENTS.VAD_SPEECH_START,
      requestId,
      turnMode: "live",
      startedAt: detectedAt,
      rms
    })) {
      cancelLivePcmTurn(false);
      setError("Could not start the live speech turn because the gateway disconnected.");
      return;
    }

    const preRollFrames = preRollFramesRef.current;
    preRollFramesRef.current = [];
    for (const preRollFrame of preRollFrames) {
      if (livePcmTurnRef.current !== turn) {
        break;
      }
      sendLivePcmFrame(preRollFrame);
    }
  }

  function sendLivePcmFrame(frame: LivePcmFrame): void {
    const turn = livePcmTurnRef.current;
    const socket = socketRef.current;
    if (
      !turn ||
      turn.cancelled ||
      !socket ||
      !canAcceptRequestEvent(requestLifecyclesRef.current, turn.requestId, [
        "recording"
      ])
    ) {
      return;
    }

    const bytes = new Uint8Array(
      frame.samples.buffer,
      frame.samples.byteOffset,
      frame.samples.byteLength
    );
    const sent = sendRaw(socket, {
      type: WS_EVENTS.AUDIO_CHUNK,
      requestId: turn.requestId,
      chunk: uint8ArrayToBase64(bytes),
      mimeType: LIVE_PCM_MIME_TYPE,
      sequence: turn.sequence++,
      turnMode: "live",
      isFinal: false
    });

    if (!sent) {
      failAudioSend(turn.requestId, "Live audio stopped because the gateway disconnected.");
    }
  }

  function endLiveSpeechTurn(reason: "silence" | "manual"): void {
    const turn = livePcmTurnRef.current;
    livePcmTurnRef.current = null;
    clearPreRoll();
    setRecording(false);
    setRecordingStatus("Transcribing...");

    if (!turn || turn.cancelled) {
      return;
    }

    const socket = socketRef.current;
    const endedAt = performance.now();
    markRequestLatency(turn.requestId, "speechEndedAt", endedAt);
    if (
      !socket ||
      !sendRaw(socket, {
        type: WS_EVENTS.AUDIO_CHUNK,
        requestId: turn.requestId,
        mimeType: LIVE_PCM_MIME_TYPE,
        sequence: turn.sequence,
        turnMode: "live",
        isFinal: true
      }) ||
      !sendRaw(socket, {
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: turn.requestId,
        endedAt,
        durationMs: endedAt - turn.startedAt,
        reason
      })
    ) {
      failAudioSend(turn.requestId, "Could not finalize live audio after the gateway disconnected.");
      return;
    }

    transitionRequest(
      requestLifecyclesRef.current,
      turn.requestId,
      "transcribing"
    );
  }

  function clearPreRoll(): void {
    preRollFramesRef.current = [];
  }

  async function getAudioInputStream(): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  }

  function cleanupLiveMode(notifyGateway = true, updateUi = true): void {
    liveModeGenerationRef.current += 1;
    liveStartingRef.current = false;
    if (updateUi) setLiveStarting(false);
    liveModeRef.current = false;
    liveListeningRef.current = false;
    cancelLivePcmTurn(notifyGateway);
    cleanupVadPipeline();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    clearPreRoll();
    speechDetectorRef.current?.reset(performance.now());
    lastVadUiUpdateAtRef.current = 0;
    if (updateUi) {
      setLiveMode(false);
      setRecording(false);
      setRecordingStatus(null);
      setVadSnapshot(null);
    }
  }

  function cancelLivePcmTurn(notifyGateway: boolean): void {
    const turn = livePcmTurnRef.current;
    if (!turn) {
      return;
    }

    turn.cancelled = true;
    const socket = socketRef.current;
    if (notifyGateway && socket) {
      const cancelledAt = performance.now();
      sendRaw(socket, {
        type: WS_EVENTS.VAD_SPEECH_END,
        requestId: turn.requestId,
        endedAt: cancelledAt,
        durationMs: cancelledAt - turn.startedAt,
        reason: "cancelled"
      });
      sendRaw(socket, {
        type: WS_EVENTS.INTERRUPT,
        requestId: turn.requestId,
        reason: "live mode stopped"
      });
    }
    cancelRequest(turn.requestId);
    setRecordingStatus(null);
  }

  function cleanupVadPipeline(): void {
    vadWorkletNodeRef.current?.port.close();
    vadWorkletNodeRef.current?.disconnect();
    vadWorkletNodeRef.current = null;
    if (vadScriptProcessorRef.current) {
      vadScriptProcessorRef.current.onaudioprocess = null;
      vadScriptProcessorRef.current.disconnect();
      vadScriptProcessorRef.current = null;
    }
    vadSourceRef.current?.disconnect();
    vadSourceRef.current = null;
    vadMuteGainRef.current?.disconnect();
    vadMuteGainRef.current = null;
    fallbackResamplerRef.current = null;
    fallbackFrameBufferRef.current?.clear();
    fallbackFrameBufferRef.current = null;
    void audioContextRef.current?.close().catch(() => undefined);
    audioContextRef.current = null;
  }

  function isPlaybackActive(): boolean {
    const audio = currentAudioRef.current;
    if (audio && !audio.paused && !audio.ended) {
      return true;
    }

    for (const queue of playbackQueuesRef.current.values()) {
      if (queue.playing) {
        return true;
      }
    }

    return false;
  }

  function getActivePlaybackRequestId(): string | null {
    for (const queue of playbackQueuesRef.current.values()) {
      if (queue.playing) {
        return queue.requestId;
      }
    }

    return null;
  }

  function getOrCreatePlaybackQueue(requestId: string): PlaybackQueue {
    const existing = playbackQueuesRef.current.get(requestId);
    if (existing) {
      return existing;
    }

    const queue: PlaybackQueue = {
      requestId,
      chunks: new Map(),
      nextSequence: 0,
      ended: false,
      playing: false
    };
    playbackQueuesRef.current.set(requestId, queue);
    return queue;
  }

  async function drainPlaybackQueue(requestId: string): Promise<void> {
    const queue = playbackQueuesRef.current.get(requestId);
    if (!queue || queue.playing || ignoredPlaybackRequestsRef.current.has(requestId)) {
      return;
    }

    const chunk = queue.chunks.get(queue.nextSequence);
    if (!chunk) {
      if (queue.ended && queue.chunks.size === 0) {
        playbackQueuesRef.current.delete(requestId);
        completeRequest(requestId);
      }
      return;
    }

    queue.chunks.delete(queue.nextSequence);
    queue.playing = true;
    const objectUrl = URL.createObjectURL(
      new Blob([chunk.bytes], { type: chunk.mimeType })
    );
    objectUrlsRef.current.add(objectUrl);
    const audio = new Audio(objectUrl);
    audio.addEventListener(
      "playing",
      () => markRequestLatency(requestId, "firstAudioPlaybackAt"),
      { once: true }
    );
    currentAudioRef.current = audio;
    currentAudioObjectUrlRef.current = objectUrl;

    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      cleanupAudioObjectUrl(objectUrl);
      playbackVadSuppressedUntilRef.current =
        performance.now() + vadConfig.playbackSuppressAfterEndMs;
      if (currentAudioRef.current === audio) {
        currentAudioRef.current = null;
        currentAudioObjectUrlRef.current = null;
      }
      const currentQueue = playbackQueuesRef.current.get(requestId);
      if (currentQueue) {
        currentQueue.nextSequence = chunk.sequence + 1;
        currentQueue.playing = false;
      }
      if (
        !ignoredPlaybackRequestsRef.current.has(requestId) &&
        canAcceptRequestEvent(requestLifecyclesRef.current, requestId)
      ) {
        sendPlaybackAck(requestId, chunk.sequence);
        void drainPlaybackQueue(requestId);
      }
    };

    audio.addEventListener("ended", finish, { once: true });
    audio.addEventListener("error", finish, { once: true });

    await startPlayback(
      { requestId, sequence: chunk.sequence, audio, objectUrl },
      currentAudioRef,
      blockedPlaybackRef,
      setManualPlaybackRequestId
    );
  }

  async function playBlockedAudio(): Promise<void> {
    await retryBlockedPlayback(blockedPlaybackRef, setManualPlaybackRequestId);
  }

  function ignorePlaybackRequest(requestId: string): void {
    ignoredPlaybackRequestsRef.current.add(requestId);
    if (ignoredPlaybackRequestsRef.current.size > 400) {
      const oldest = ignoredPlaybackRequestsRef.current.values().next().value as
        | string
        | undefined;
      if (oldest) {
        ignoredPlaybackRequestsRef.current.delete(oldest);
      }
    }
    cleanupPlaybackQueue(requestId);
  }

  function cleanupPlaybackQueue(requestId: string): void {
    const blocked = blockedPlaybackRef.current;
    if (blocked?.requestId === requestId) {
      blocked.audio.pause();
      cleanupAudioObjectUrl(blocked.objectUrl);
      blockedPlaybackRef.current = null;
      setManualPlaybackRequestId(null);
    }

    const audio = currentAudioRef.current;
    if (audio) {
      audio.pause();
      currentAudioRef.current = null;
    }
    if (currentAudioObjectUrlRef.current) {
      cleanupAudioObjectUrl(currentAudioObjectUrlRef.current);
      currentAudioObjectUrlRef.current = null;
    }

    playbackQueuesRef.current.delete(requestId);
  }

  function cleanupAllPlayback(updateUi = true): void {
    currentAudioRef.current?.pause();
    currentAudioRef.current = null;
    currentAudioObjectUrlRef.current = null;
    playbackQueuesRef.current.clear();
    blockedPlaybackRef.current = null;
    objectUrlsRef.current.forEach((objectUrl) => URL.revokeObjectURL(objectUrl));
    objectUrlsRef.current.clear();
    if (updateUi) {
      setManualPlaybackRequestId(null);
    }
  }

  function cleanupAudioObjectUrl(objectUrl: string): void {
    URL.revokeObjectURL(objectUrl);
    objectUrlsRef.current.delete(objectUrl);
  }

  function sendPlaybackAck(requestId: string, sequence: number): void {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    sendRaw(socket, {
      type: WS_EVENTS.PLAYBACK_ACK,
      requestId,
      sequence
    });
  }

  function setCurrentRequest(requestId: string): void {
    activeRequestIdRef.current = requestId;
    setActiveRequestId(requestId);
  }

  function clearCurrentRequest(requestId?: string): void {
    if (requestId && activeRequestIdRef.current !== requestId) {
      return;
    }
    activeRequestIdRef.current = null;
    setActiveRequestId(null);
  }

  function completeRequest(requestId: string): void {
    settleRequest(requestLifecyclesRef.current, requestId, "completed");
    settleRequestLatency(requestId, "completed");
    playbackQueuesRef.current.delete(requestId);
    clearCurrentRequest(requestId);
  }

  function removePendingReply(requestId: string): void {
    setMessages((current) => current.filter((message) =>
      !(message.requestId === requestId && message.role === "assistant" && message.content === "")
    ));
  }

  function cancelRequest(
    requestId: string,
    latencyStatus: Exclude<LatencyRequestStatus, "active" | "completed"> =
      "interrupted"
  ): void {
    if (canAcceptRequestEvent(requestLifecyclesRef.current, requestId, [
      "recording", "finalizing", "transcribing"
    ])) setRecordingStatus(null);
    settleRequest(requestLifecyclesRef.current, requestId, "cancelled");
    removePendingReply(requestId);
    settleRequestLatency(requestId, latencyStatus);
    ignorePlaybackRequest(requestId);

    const pttContext = pttRecordingRef.current;
    if (pttContext?.requestId === requestId && !pttContext.cancelled) {
      pttContext.cancelled = true;
      if (pttContext.recorder.state !== "inactive") {
        pttContext.recorder.stop();
      }
      cleanupPushToTalkRecording(pttContext);
    }

    const liveTurn = livePcmTurnRef.current;
    if (liveTurn?.requestId === requestId) {
      liveTurn.cancelled = true;
      livePcmTurnRef.current = null;
      speechDetectorRef.current?.cancelTurn(performance.now());
      clearPreRoll();
      setRecording(false);
    }

    clearCurrentRequest(requestId);
  }

  function cancelRequestsAfterDisconnect(): void {
    for (const requestId of cancelActiveRequests(requestLifecyclesRef.current)) {
      removePendingReply(requestId);
      ignorePlaybackRequest(requestId);
      settleRequestLatency(requestId, "interrupted");
    }
    cleanupAllPlayback();
    cancelPushToTalkRecording(false, true);
    cleanupLiveMode(false);
    activeRequestIdRef.current = null;
    setActiveRequestId(null);
    setRecording(false);
    setRecordingStatus(null);
  }

  function beginRequestLatency(
    requestId: string,
    kind: LatencyRequestKind,
    now = performance.now()
  ): void {
    setLatencySnapshot(
      beginLatencyRequest(latencyRegistryRef.current, requestId, kind, now)
    );
  }

  function markRequestLatency(
    requestId: string,
    mark: Parameters<typeof markLatency>[2],
    now = performance.now()
  ): void {
    const snapshot = markLatency(
      latencyRegistryRef.current,
      requestId,
      mark,
      now
    );
    if (!snapshot) return;
    setLatencySnapshot((current) =>
      !current || current.requestId === requestId ? snapshot : current
    );
  }

  function settleRequestLatency(
    requestId: string,
    status: Exclude<LatencyRequestStatus, "active">
  ): void {
    const snapshot = settleLatencyRequest(
      latencyRegistryRef.current,
      requestId,
      status
    );
    if (!snapshot) return;
    setLatencySnapshot((current) =>
      !current || current.requestId === requestId ? snapshot : current
    );
  }

  return (
    <main className="shell">
      <header className="header">
        <div>
          <h1>OpenGPT Live</h1>
          {isLocalDemo ? (
            <p>
              <strong>Local demo</strong> · Audio stays on this computer. The
              transcript and reply are simulated. A chime tests playback.
            </p>
          ) : (
            <p>Live voice, streaming transcripts, and barge-in over WebSocket</p>
          )}
        </div>
        <div className={connected ? "status connected" : "status"}>
          {connectionStatus === "connected"
            ? "Connected"
            : connectionStatus === "reconnecting"
              ? "Reconnecting"
              : connectionStatus === "connecting"
                ? "Connecting"
                : "Disconnected"}
        </div>
      </header>

      <section className="meta">
        <span>Gateway: {gatewayUrl}</span>
        <span>Session: {sessionId ?? "pending"}</span>
        {!connected ? (
          <button
            ref={reconnectButtonRef}
            className="secondary"
            type="button"
            onClick={() => reconnectNowRef.current?.()}
          >
            Reconnect now
          </button>
        ) : null}
      </section>

      <LatencyPanel snapshot={latencySnapshot} />
      <VadPanel
        snapshot={vadSnapshot}
        liveMode={liveMode}
        adaptiveEnabled={vadConfig.adaptiveEnabled}
      />

      <section className="messages" aria-live="polite">
        {messages.length === 0 ? (
          <p className="empty">
            {isLocalDemo
              ? "Send a message to test playback. Press and hold “Hold to Talk” to try the microphone."
              : "Type a message, hold to talk, or turn on Live mode."}
          </p>
        ) : (
          messages.map((message) => (
            <article
              className={`message ${message.role}${message.transient ? " transient" : ""}`}
              key={message.id}
            >
              <strong>{message.role === "user" ? "You" : "Assistant"}</strong>
              {message.source === "audio" ? (
                <span>{isLocalDemo ? "demo transcript" : "transcribed speech"}</span>
              ) : null}
              <p>{message.content || "..."}</p>
            </article>
          ))
        )}
      </section>

      {recordingStatus ? <p className="notice">{recordingStatus}</p> : null}
      {manualPlaybackRequestId ? (
        <button className="playbackButton" type="button" onClick={playBlockedAudio}>
          播放语音回复
        </button>
      ) : null}
      {micError === noSignalMessage ? (
        <div className="error micRecovery" role="alert">
          <span>{micError}</span>
          <button
            type="button"
            disabled={!connected || recording || liveStarting || livePermissionPending || pttPermissionPending}
            onClick={() => void toggleLiveMode()}
          >
            Retry microphone
          </button>
          <button
            type="button"
            onClick={() => {
              setMicError(null);
              textInputRef.current?.focus();
            }}
          >
            Use text
          </button>
        </div>
      ) : micError ? <p className="error" role="alert">{micError}</p> : null}
      {connectionNotice ? <p className="notice">{connectionNotice}</p> : null}
      {error ? (
        <p
          className="error"
          role={error === textSendFailure ? "alert" : error === speechFailure ? "status" : undefined}
        >
          {error}
        </p>
      ) : null}

      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          sendMessage();
        }}
      >
        <input
          ref={textInputRef}
          aria-label="Message"
          placeholder="Type a message"
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
        <button type="submit" disabled={!canSend}>
          Send
        </button>
        <button
          className={liveMode ? "recording" : "secondary"}
          type="button"
          disabled={!connected || liveStarting || livePermissionPending || pttPermissionPending || (!liveMode && recording)}
          onClick={() => {
            void toggleLiveMode();
          }}
        >
          {liveMode ? "Live on" : "Live experimental"}
        </button>
        <button
          className={recording ? "recording" : "secondary"}
          type="button"
          disabled={
            pttPermissionPending && pttHeld
              ? false
              : liveMode || liveStarting || livePermissionPending || !connected ||
                pttPermissionPending || (Boolean(activeRequestId) && !recording)
          }
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            // The permission/recording notice can move this button under a
            // stationary pointer. Keep receiving events until actual release.
            event.currentTarget.setPointerCapture(event.pointerId);
            beginPushToTalkHold(event.pointerId);
          }}
          onPointerUp={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            endPushToTalkHold(event.pointerId);
          }}
          onPointerCancel={(event) => {
            if (event.isPrimary) endPushToTalkHold(event.pointerId);
          }}
          onLostPointerCapture={(event) => {
            if (event.isPrimary) endPushToTalkHold(event.pointerId);
          }}
          onKeyDown={(event) => {
            if (event.key !== " " || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            if (!event.repeat) beginPushToTalkHold("keyboard");
          }}
          onKeyUp={(event) => {
            if (event.key !== " ") return;
            event.preventDefault();
            endPushToTalkHold("keyboard");
          }}
          onBlur={() => endPushToTalkHold("keyboard")}
        >
          {recording && !liveMode ? "Release" : "Hold to Talk"}
        </button>
        <button
          className="secondary"
          type="button"
          disabled={!activeRequestId}
          onClick={stopResponse}
        >
          Stop
        </button>
      </form>
    </main>
  );
}

function LatencyPanel({ snapshot }: { snapshot: LatencySnapshot | null }) {
  const metrics = [
    ["STT first partial", snapshot?.sttFirstPartialMs],
    ["Final transcript", snapshot?.sttFinalMs],
    ["LLM first token", snapshot?.llmFirstDeltaMs],
    ["TTS first audio", snapshot?.ttsFirstAudioMs],
    ["Speech end → audio", snapshot?.speechEndToFirstAudioMs]
  ] as const;

  return (
    <section className="latencyPanel" aria-label="Voice latency metrics">
      <div className="latencyHeading">
        <strong>Latency</strong>
        <span>
          {snapshot
            ? `${snapshot.kind.toUpperCase()} · ${snapshot.status}`
            : "waiting for a request"}
        </span>
      </div>
      <dl>
        {metrics.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value === undefined ? "—" : `${value} ms`}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function VadPanel({
  snapshot,
  liveMode,
  adaptiveEnabled
}: {
  snapshot: VadSnapshot | null;
  liveMode: boolean;
  adaptiveEnabled: boolean;
}) {
  const state = !liveMode
    ? "off"
    : snapshot?.state === "calibrating"
      ? `calibrating ${Math.round(snapshot.calibrationProgress * 100)}%`
      : (snapshot?.state ?? "starting");

  return (
    <section className="vadPanel" aria-label="Voice activity detector status">
      <div className="vadHeading">
        <strong>Voice activity</strong>
        <span>
          {snapshot?.adaptive ?? adaptiveEnabled
            ? liveMode
              ? "adaptive"
              : "adaptive ready"
            : "fixed fallback"}
        </span>
      </div>
      <dl>
        <div>
          <dt>State</dt>
          <dd>{state}</dd>
        </div>
        <div>
          <dt>RMS</dt>
          <dd>{formatVadLevel(snapshot?.rms)}</dd>
        </div>
        <div>
          <dt>Noise floor</dt>
          <dd>{formatVadLevel(snapshot?.noiseFloor)}</dd>
        </div>
        <div>
          <dt>Speech / silence</dt>
          <dd>
            {formatVadLevel(snapshot?.speechThreshold)} / {formatVadLevel(snapshot?.silenceThreshold)}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function formatVadLevel(value: number | undefined): string {
  return value === undefined ? "—" : value.toFixed(4);
}

function selectAudioMimeType(): string {
  const preferred = ["audio/webm;codecs=opus", "audio/webm"];
  return preferred.find((mimeType) => MediaRecorder.isTypeSupported?.(mimeType)) ?? "";
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return uint8ArrayToBase64(bytes);
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return btoa(binary);
}

function base64ToUint8Array(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes;
}

function calculatePcm16Rms(samples: Int16Array): number {
  let sumSquares = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const normalized = samples[index] / 0x8000;
    sumSquares += normalized * normalized;
  }

  return samples.length === 0 ? 0 : Math.sqrt(sumSquares / samples.length);
}
