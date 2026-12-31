export type LLMRole = "system" | "user" | "assistant";

export * from "./streaming-stt";

export interface LLMMessage {
  role: LLMRole;
  content: string;
}

export interface LLMStreamChunk {
  delta: string;
}

export interface ProviderCallOptions {
  signal?: AbortSignal;
}

export interface STTAudioInput {
  data: Uint8Array;
  mimeType: string;
  filename?: string;
}

export interface TTSSynthesisInput {
  text: string;
  voice?: string;
  format?: string;
  sampleRate?: number;
}

export interface TTSStreamChunk {
  audio: Uint8Array;
  mimeType: string;
  format: string;
  sampleRate?: number;
  channels?: number;
}

export interface LLMProvider {
  streamText(
    messages: LLMMessage[],
    options?: ProviderCallOptions
  ): AsyncIterable<LLMStreamChunk>;
}

export interface STTProvider {
  transcribe(input: STTAudioInput, options?: ProviderCallOptions): Promise<{
    text: string;
  }>;
}

export interface TTSProvider {
  synthesize(
    input: TTSSynthesisInput,
    options?: ProviderCallOptions
  ): AsyncIterable<TTSStreamChunk>;
}

export interface OpenAILLMProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface OpenAIWhisperProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface OpenAITTSProviderConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  format?: string;
}

const MAX_PROVIDER_TEXT_LENGTH = 4 * 1024 * 1024;

interface OpenAIChatCompletionChunk {
  error?: unknown;
  choices?: Array<{
    delta?: {
      content?: string;
    };
  }>;
}

const HOSTED_CHAT_MODEL = "gpt-6-luna";

export class OpenAILLMProvider implements LLMProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(config: OpenAILLMProviderConfig = {}) {
    this.apiKey = firstNonEmpty(config.apiKey, process.env.OPENAI_API_KEY) ?? "";
    this.baseUrl = stripTrailingSlash(
      firstNonEmpty(config.baseUrl, process.env.OPENAI_BASE_URL) ??
        "https://api.openai.com/v1"
    );
    this.model =
      firstNonEmpty(config.model, process.env.OPENAI_MODEL) ??
      (isOpenAIHostedUrl(this.baseUrl) ? HOSTED_CHAT_MODEL : "gpt-4o-mini");
  }

  async *streamText(
    messages: LLMMessage[],
    options: ProviderCallOptions = {}
  ): AsyncIterable<LLMStreamChunk> {
    options.signal?.throwIfAborted();
    const hosted = isOpenAIHostedUrl(this.baseUrl);
    if (!this.apiKey && hosted) {
      throw new Error("OPENAI_API_KEY is required");
    }

    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        ...authorizationHeader(this.apiKey),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: true,
        ...(hosted && this.model === HOSTED_CHAT_MODEL ? { reasoning_effort: "none" } : {})
      }),
      signal: options.signal
    });

    const body = responseBody(response, "OpenAI-compatible API");
    let receivedText = false;
    for await (const event of sseEvents(body, options.signal)) {
      if (options.signal?.aborted) return;
      if (event === "[DONE]") break;
      let parsed: OpenAIChatCompletionChunk;
      try {
        parsed = JSON.parse(event);
      } catch {
        throw new Error("OpenAI-compatible API returned invalid SSE JSON");
      }
      if (
        !parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.error != null ||
        (parsed.choices !== undefined && !Array.isArray(parsed.choices))
      ) {
        throw new Error("OpenAI-compatible API returned an invalid stream event");
      }
      // Usage-only events can omit choices or supply an empty array.
      if (!parsed.choices?.length) continue;
      const choice = parsed.choices[0];
      if (
        !choice || typeof choice !== "object" || Array.isArray(choice) ||
        (choice.delta != null && (typeof choice.delta !== "object" || Array.isArray(choice.delta)))
      ) {
        throw new Error("OpenAI-compatible API returned an invalid stream event");
      }
      const delta = choice.delta?.content;
      if (delta == null || delta === "") continue;
      if (typeof delta !== "string") {
        throw new Error("OpenAI-compatible API returned an invalid text delta");
      }
      receivedText = true;
      yield { delta };
    }
    if (!receivedText && !options.signal?.aborted) {
      throw new Error("OpenAI-compatible API returned no text");
    }
  }
}

export class OpenAIWhisperProvider implements STTProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(config: OpenAIWhisperProviderConfig = {}) {
    this.apiKey = firstNonEmpty(
      config.apiKey,
      process.env.STT_API_KEY,
      process.env.OPENAI_API_KEY
    ) ?? "";
    this.baseUrl = stripTrailingSlash(
      firstNonEmpty(
        config.baseUrl,
        process.env.STT_BASE_URL,
        process.env.OPENAI_BASE_URL
      ) ??
        "https://api.openai.com/v1"
    );
    this.model = firstNonEmpty(config.model, process.env.STT_MODEL) ?? "whisper-1";
  }

  async transcribe(
    input: STTAudioInput,
    options: ProviderCallOptions = {}
  ): Promise<{ text: string }> {
    options.signal?.throwIfAborted();
    if (!this.apiKey && isOpenAIHostedUrl(this.baseUrl)) {
      throw new Error("STT_API_KEY or OPENAI_API_KEY is required");
    }

    if (!input.data.byteLength || !input.mimeType.trim() || /[\r\n]/.test(input.mimeType)) {
      throw new Error("STT requires non-empty audio and a valid MIME type");
    }
    const formData = new FormData();
    formData.append("model", this.model);
    formData.append(
      "file",
      new Blob([input.data], { type: input.mimeType }),
      input.filename ?? filenameForMimeType(input.mimeType)
    );

    const response = await fetch(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: {
        ...authorizationHeader(this.apiKey)
      },
      body: formData,
      signal: options.signal
    });

    const body = responseBody(response, "OpenAI-compatible STT API");
    const decoder = new TextDecoder();
    let json = "";
    for await (const chunk of readBody(body, options.signal)) {
      json += decoder.decode(chunk, { stream: true });
      if (json.length > MAX_PROVIDER_TEXT_LENGTH) throw new Error("STT response too large");
    }
    options.signal?.throwIfAborted();
    let parsed: { text?: unknown; error?: unknown };
    try {
      parsed = JSON.parse(json + decoder.decode());
    } catch {
      throw new Error("OpenAI-compatible STT API returned invalid JSON");
    }
    if (parsed?.error != null) throw new Error("OpenAI-compatible STT API returned an invalid response");
    if (typeof parsed?.text !== "string" || !parsed.text.trim()) {
      throw new Error("OpenAI-compatible STT API returned no text");
    }
    return { text: parsed.text };
  }
}

export class OpenAITTSProvider implements TTSProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly format: string;

  constructor(config: OpenAITTSProviderConfig = {}) {
    this.apiKey = firstNonEmpty(
      config.apiKey,
      process.env.TTS_API_KEY,
      process.env.OPENAI_API_KEY
    ) ?? "";
    this.baseUrl = stripTrailingSlash(
      firstNonEmpty(
        config.baseUrl,
        process.env.TTS_BASE_URL,
        process.env.OPENAI_BASE_URL
      ) ??
        "https://api.openai.com/v1"
    );
    this.model = firstNonEmpty(config.model, process.env.TTS_MODEL) ?? "tts-1";
    this.voice = firstNonEmpty(config.voice, process.env.TTS_VOICE) ?? "alloy";
    this.format = firstNonEmpty(config.format, process.env.TTS_FORMAT) ?? "mp3";
  }

  get configured(): boolean {
    return this.apiKey.length > 0 || !isOpenAIHostedUrl(this.baseUrl);
  }

  async *synthesize(
    input: TTSSynthesisInput,
    options: ProviderCallOptions = {}
  ): AsyncIterable<TTSStreamChunk> {
    options.signal?.throwIfAborted();
    if (!this.apiKey && isOpenAIHostedUrl(this.baseUrl)) {
      throw new Error("TTS_API_KEY or OPENAI_API_KEY is required");
    }

    if (!input.text.trim()) throw new Error("TTS requires non-empty text");
    const format = firstNonEmpty(input.format) ?? this.format;
    const response = await fetch(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        ...authorizationHeader(this.apiKey),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        input: input.text,
        voice: firstNonEmpty(input.voice) ?? this.voice,
        response_format: format
      }),
      signal: options.signal
    });

    const body = responseBody(response, "OpenAI-compatible TTS API");
    if (/^(text\/|application\/(?:[^;]+\+)?json)/i.test(response.headers.get("content-type") ?? "")) {
      void body.cancel().catch(() => undefined);
      throw new Error("OpenAI-compatible TTS API returned non-audio content");
    }
    const mimeType = mimeTypeForAudioFormat(format);
    let received = false;
    for await (const audio of readBody(body, options.signal)) {
      if (options.signal?.aborted) return;
      received = true;
      yield { audio, mimeType, format, sampleRate: input.sampleRate };
    }
    if (!received && !options.signal?.aborted) {
      throw new Error("OpenAI-compatible TTS API returned empty audio");
    }
  }
}

export function isOpenAIHostedUrl(value: string): boolean {
  try {
    return new URL(value).hostname.toLowerCase().replace(/\.$/, "") === "api.openai.com";
  } catch {
    // Invalid provider URLs should not accidentally bypass credential checks.
    return true;
  }
}

function authorizationHeader(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value !== undefined && value.trim().length > 0)?.trim();
}

function filenameForMimeType(mimeType: string): string {
  if (mimeType.includes("webm")) {
    return "recording.webm";
  }
  if (mimeType.includes("mp4")) {
    return "recording.mp4";
  }
  if (mimeType.includes("mpeg")) {
    return "recording.mp3";
  }
  if (mimeType.includes("wav")) {
    return "recording.wav";
  }
  return "recording.webm";
}

function mimeTypeForAudioFormat(format: string): string {
  switch (format) {
    case "aac":
      return "audio/aac";
    case "flac":
      return "audio/flac";
    case "mp3":
      return "audio/mpeg";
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

function responseBody(response: Response, provider: string): ReadableStream<Uint8Array> {
  if (!response.ok) {
    // Error bodies can be unbounded and contain credentials or user audio/text.
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${provider} error ${response.status}`);
  }
  if (!response.body) throw new Error(`${provider} returned no response body`);
  return response.body;
}

async function* readBody(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  let released = false;
  const cancel = () => {
    if (released) return;
    released = true;
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done || signal?.aborted) return;
      if (value.byteLength) yield value;
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}

async function* sseEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const decoder = new TextDecoder();
  let line = "";
  let afterCR = false;
  let data: string[] = [];
  let size = 0;

  function* consume(text: string) {
    // A CR can be a standalone delimiter or half of a CRLF across reads.
    for (const part of text.split(/([\r\n])/)) {
      if (!part) continue;
      if (afterCR && part === "\n") {
        afterCR = false;
        continue;
      }
      afterCR = part === "\r";
      if (!afterCR && part !== "\n") {
        size += part.length;
        if (size > MAX_PROVIDER_TEXT_LENGTH) throw new Error("SSE event too large");
        line += part;
        continue;
      }
      if (!line) {
        size = 0;
        const event = data.join("\n").trim();
        if (event) {
          // A few compatible servers put separate complete chunks on adjacent
          // data lines. Preserve those while joining true multiline JSON.
          if (data.length > 1 && data.every(isCompleteDataLine)) {
            for (const value of data) if (value.trim()) yield value.trim();
          } else {
            yield event;
          }
        }
        data = [];
      } else if (line === "data" || line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
      line = "";
    }
  }

  for await (const chunk of readBody(body, signal)) {
    yield* consume(decoder.decode(chunk, { stream: true }));
  }
  // Some compatible servers close immediately after the last data line.
  if (!signal?.aborted) yield* consume(decoder.decode() + "\n\n");
}

function isCompleteDataLine(line: string): boolean {
  if (!line.trim() || line.trim() === "[DONE]") return true;
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}
