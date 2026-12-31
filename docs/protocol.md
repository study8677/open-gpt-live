# WebSocket Protocol

OpenGPT Live uses a JSON WebSocket protocol between the browser client and the Voice Session Gateway.

This MVP implements text input, push-to-talk audio input, experimental live voice input, and TTS audio output:

```text
browser text input -> WebSocket -> gateway -> LLM stream -> WebSocket -> browser token display
browser audio chunks -> WebSocket -> gateway -> STT -> user text -> LLM stream
browser VAD -> WebSocket -> gateway -> partial/final STT -> LLM stream
LLM text -> gateway TTS -> WebSocket -> browser audio playback
```

The push-to-talk path records a whole turn, aggregates MediaRecorder chunks in the gateway, transcribes the complete audio file once, and then submits the transcript into the same user text flow.
Live Mode uses browser-side VAD to mark speech boundaries while reusing the same `audio.chunk` channel. The AudioWorklet continuously produces 24 kHz mono PCM16 frames and the browser keeps a short pre-roll before VAD confirmation. When Realtime STT is enabled, the Gateway forwards those frames incrementally and maps provider deltas to `transcript.partial`. If Realtime STT is disabled or fails, the Gateway can periodically transcribe the accumulated audio and always uses batch STT as the final fallback.
The TTS output path segments the assistant text and streams MP3 chunks back to the browser for queued playback.

## Latency measurements

The Web app keeps first-observation milestones per `requestId` with the browser's monotonic `performance.now()` clock. The panel shows a dash when a milestone does not apply or has not happened yet. Completed measurements remain visible when a request is interrupted or fails.

| Panel metric | Definition | 中文口径 |
|---|---|---|
| `STT first partial` | speech start -> first `transcript.partial` received | 开始说话到首个临时转写 |
| `Final transcript` | speech end -> `transcript.final` received | 停止说话到最终转写 |
| `LLM first token` | final transcript (or text request start) -> first `llm.delta` received | 最终转写到模型首字；文字请求则从发送开始 |
| `TTS first audio` | first `llm.delta` -> the browser audio element's first `playing` event | 模型首字到浏览器真正开始播放 |
| `Speech end -> audio` | speech end -> first browser `playing` event | 停止说话到听见首音的端到端等待 |

The Gateway separately measures provider-side stages using its own injected monotonic clock. Browser and Gateway timestamps are never subtracted from each other, because their time origins are unrelated. Text turns therefore show dashes for STT metrics; push-to-talk commonly has no partial transcript; requests without TTS show dashes for audio metrics.

## Connection

Default gateway URL:

```text
ws://localhost:8787
```

The web app reads the URL from:

```text
NEXT_PUBLIC_GATEWAY_WS_URL
```

## Message Envelope

Every message is a JSON object with a `type` field.

```json
{
  "type": "event.name"
}
```

Request-scoped messages should include a `requestId`. The browser generates this ID for `user.text`, and the gateway echoes it in `llm.delta` and `llm.done`.

Use a fresh request ID per turn. Starting another text or audio turn supersedes the current turn on that connection. The gateway ignores a text submission or speech start that reuses the active ID. A scoped interrupt only affects the matching request. An interrupt without an ID cancels the active turn.

IDs, MIME types, voice names and format names must be nonblank and at most 256 UTF-16 code units long. Sequence numbers and segment indices are non-negative safe integers. Speech timestamps, durations and RMS readings must be finite and non-negative. Browser timestamps and durations may include fractional milliseconds.

## Implemented Events

### `session.start`

Direction: client -> gateway

Starts or identifies a connection-local session. The client may provide a `sessionId`, but the Gateway can also create one. The current in-memory implementation does not restore history from a previous connection merely because the same ID is supplied.

```json
{
  "type": "session.start",
  "sessionId": "optional-existing-session-id"
}
```

Direction: gateway -> client

Confirms the active session.

```json
{
  "type": "session.start",
  "sessionId": "generated-session-id",
  "status": "ready",
  "speechOnlyErrors": true
}
```

The optional boolean `speechOnlyErrors` in the initial greeting offers independent
speech errors. A browser that can keep receiving text after `tts.end(error)`
opts in on that connection by replying once:

```json
{ "type": "session.start", "speechOnlyErrors": true }
```

This capability-only reply receives no further greeting. The Gateway uses the
negotiated value when it starts each assistant response. Missing or false means
legacy behavior. A browser receiving no offer sends no reply.

### `user.text`

Direction: client -> gateway

Sends a nonblank text message of up to 65,536 UTF-16 code units to the gateway.

```json
{
  "type": "user.text",
  "requestId": "request-uuid",
  "text": "Explain the architecture of OpenGPT Live."
}
```

Gateway behavior:

- If validation fails, returns an `error` with the submitted `requestId` when the ID is valid and does not belong to an active turn.
- Sends the system prompt, retained conversation history and current user text to the configured LLM provider.
- Streams response chunks back as `llm.delta`.
- Segments assistant text and streams speech back as `tts.chunk` when TTS is configured.
- Saves the user message and nonblank assistant reply together when the LLM completes normally. Failed or interrupted text generation leaves history unchanged.
- Retains up to 32 complete pairs totaling at most 131,072 UTF-16 code units. The gateway evicts the oldest pairs first and always keeps the system prompt.

### `audio.chunk`

Direction: client -> gateway

Sends one MediaRecorder chunk for the current push-to-talk turn. The browser should send chunks as base64 strings and mark the turn complete with a final message after `MediaRecorder.stop()` has emitted its last `dataavailable` event.

```json
{
  "type": "audio.chunk",
  "requestId": "request-uuid",
  "chunk": "GkXfow==",
  "mimeType": "audio/webm;codecs=opus",
  "sequence": 0,
  "turnMode": "ptt",
  "isFinal": false
}
```

Final message:

```json
{
  "type": "audio.chunk",
  "requestId": "request-uuid",
  "mimeType": "audio/webm;codecs=opus",
  "sequence": 5,
  "turnMode": "ptt",
  "isFinal": true
}
```

Gateway behavior:

- Aggregates one recording at a time by `requestId`. Start at sequence zero and increment by one for every frame, including the final marker. Keep the same MIME type and turn mode. Duplicate or missing sequences during recording invalidate the turn.
- Reports a malformed first frame with the submitted ID when it is valid and unused. Late frames after the final marker cannot cancel transcription or playback. The gateway remembers the last 64 completed or superseded audio IDs to ignore replays.
- Accepts standard base64 with or without padding. Only a final marker may omit the chunk or send an empty string. Empty turns never reach STT.
- Rejects turns larger than 25 MiB or more than 65,536 data frames. Each outbound TTS chunk is also limited to 25 MiB of decoded audio.
- Transcribes the full turn with the configured STT provider after `isFinal: true`.
- Sends `transcript.final`.
- Uses the transcript as the user message under the same history rules as text input.
- Streams the assistant response through `llm.delta`.
- Streams generated speech through `tts.start`, `tts.chunk`, and `tts.end` when TTS is configured.

In Live Mode, `audio.chunk` uses `turnMode: "live"`, `mimeType: "audio/pcm;rate=24000"`, and is scoped by `vad.speech_start` / `vad.speech_end`:

```json
{
  "type": "audio.chunk",
  "requestId": "request-uuid",
  "chunk": "AQACAA==",
  "mimeType": "audio/pcm;rate=24000",
  "sequence": 0,
  "turnMode": "live",
  "isFinal": false
}
```

The Gateway forwards these frames to Streaming STT when configured. The default 15-second deadline for the final transcript begins at speech end and includes any remaining connection setup time. Only `transcript.final` is submitted to the LLM. For batch fallback, PCM16 frames are wrapped in a valid mono WAV container before they are sent to the batch STT adapter.

### `vad.speech_start`

Direction: client -> gateway

Marks the start of a live-mode speech turn detected by client-side VAD.

```json
{
  "type": "vad.speech_start",
  "requestId": "request-uuid",
  "turnMode": "live",
  "startedAt": 1710000000000,
  "rms": 0.031
}
```

### `vad.speech_end`

Direction: client -> gateway

Marks the end of a live-mode speech turn. The client should send this after the final `audio.chunk` for the same `requestId`.

```json
{
  "type": "vad.speech_end",
  "requestId": "request-uuid",
  "endedAt": 1710000002400,
  "durationMs": 2400,
  "reason": "silence"
}
```

### `transcript.partial`

Direction: gateway -> client

Sends an interim transcript for an active live-mode turn. It is not appended to gateway conversation history.

```json
{
  "type": "transcript.partial",
  "requestId": "request-uuid",
  "text": "What is the weather",
  "sequence": 0,
  "isStable": false
}
```

### `transcript.final`

Direction: gateway -> client

Sends the final speech-to-text result for an audio turn.

```json
{
  "type": "transcript.final",
  "requestId": "request-uuid",
  "text": "What time is it now?"
}
```

The client should render this as the user message for the same `requestId`.

### `llm.delta`

Direction: gateway -> client

Streams one chunk of assistant text.

```json
{
  "type": "llm.delta",
  "requestId": "request-uuid",
  "delta": "OpenGPT"
}
```

The client should append `delta` to the assistant message with the same `requestId`.

### `llm.done`

Direction: gateway -> client

Marks the end of a streamed response.

```json
{
  "type": "llm.done",
  "requestId": "request-uuid",
  "reason": "stop"
}
```

Supported reasons:

- `stop`: normal completion.
- `interrupted`: user or gateway interrupted the active stream.
- `error`: provider or gateway error.

`llm.done` marks the end of the text stream. If TTS is configured, the request can remain active until the gateway sends `tts.end`.

### `tts.start`

Direction: gateway -> client

Starts the speech stream for a request.

```json
{
  "type": "tts.start",
  "requestId": "request-uuid",
  "voice": "alloy",
  "format": "mp3",
  "mimeType": "audio/mpeg"
}
```

### `tts.chunk`

Direction: gateway -> client

Sends one base64-encoded generated speech chunk. Chunks are ordered by `sequence`; the browser should buffer out-of-order chunks and play them sequentially.

```json
{
  "type": "tts.chunk",
  "requestId": "request-uuid",
  "sequence": 0,
  "chunk": "//sQAA==",
  "mimeType": "audio/mpeg",
  "segmentIndex": 0,
  "isFinal": false
}
```

### `tts.end`

Direction: gateway -> client

Marks the end of speech output for a request.

```json
{
  "type": "tts.end",
  "requestId": "request-uuid",
  "reason": "stop"
}
```

Supported reasons:

- `stop`: normal completion.
- `interrupted`: user or gateway interrupted the active stream.
- `error`: speech output failed. Discard queued audio for this request.

On synthesis failure the Gateway stops generating speech for this reply and
continues the text stream. The next request can use speech again.

- With `speechOnlyErrors` negotiated, the Gateway sends `tts.end` with
  `reason: "error"` immediately, before or after `llm.done`. Show a speech warning
  and keep displaying deltas until `llm.done`.
- Older clients settle on either error. Without opt-in, the Gateway waits until
  all text and `llm.done` have been sent before reporting a request-level
  `error` and `tts.end` with `reason: "error"`. This keeps the visible reply in
  sync with session history. If interrupted first, the partial reply stays out
  of history and the usual interruption events replace the deferred error.
- A request-level `error`, including one from an older Gateway, still ends the
  request immediately.

### `playback.ack`

Direction: client -> gateway

Acknowledges that the browser finished playing a TTS chunk. The current gateway accepts this message for protocol completeness; it does not yet use it for flow control.

```json
{
  "type": "playback.ack",
  "requestId": "request-uuid",
  "sequence": 0
}
```

### `interrupt`

Direction: client -> gateway

Requests cancellation of the active stream. The optional `reason` string can contain up to 256 UTF-16 code units.

```json
{
  "type": "interrupt",
  "requestId": "request-uuid",
  "reason": "user clicked stop"
}
```

Gateway behavior:

- Calls `AbortController.abort()` on the active LLM/TTS request.
- Stops forwarding late LLM or TTS chunks for that request.
- Sends `llm.done` with `reason: "interrupted"`.
- Sends `tts.end` with `reason: "interrupted"` if TTS had started.
- Does not append the partial assistant response to session history.

When a request is cancelled by an interruption, request error, or disconnect, the Web app removes its empty assistant reply from the transcript. The user message and any reply text already received stay visible.

## Error Message

Direction: gateway -> client

```json
{
  "type": "error",
  "requestId": "optional-request-id",
  "message": "Human-readable error"
}
```
