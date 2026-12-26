import {
  isOpenAIHostedUrl,
  type OpenAIRealtimeTranscriptionDelay
} from "@open-gpt-live/adapters";
import { isMetadata } from "@open-gpt-live/protocol";

export interface GatewayRuntimeConfig {
  host: string;
  port: number;
  allowedOrigins: string[];
  logLevel: "debug" | "info" | "warn" | "error";
  ttsEnabled: boolean;
  ttsFormat: string;
  ttsVoice?: string;
  realtimeSttEnabled: boolean;
  realtimeSttLanguage?: string;
  realtimeSttDelay?: OpenAIRealtimeTranscriptionDelay;
}

const realtimeDelayValues = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh"
] as const;

export function loadGatewayRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env
): GatewayRuntimeConfig {
  const port = parseInteger(env.GATEWAY_PORT, 8787, "GATEWAY_PORT", 0, 65_535);
  const production = nonEmpty(env.NODE_ENV) === "production";
  const openAiApiKey = nonEmpty(env.OPENAI_API_KEY);
  const openAiBaseUrl =
    nonEmpty(env.OPENAI_BASE_URL) ?? "https://api.openai.com/v1";
  const sttApiKey = nonEmpty(env.STT_API_KEY) ?? openAiApiKey;
  const sttBaseUrl = nonEmpty(env.STT_BASE_URL) ?? openAiBaseUrl;
  const ttsApiKey = nonEmpty(env.TTS_API_KEY) ?? openAiApiKey;
  const ttsBaseUrl = nonEmpty(env.TTS_BASE_URL) ?? openAiBaseUrl;

  validateEndpoint(openAiBaseUrl, "OPENAI_BASE_URL");
  validateEndpoint(sttBaseUrl, "STT_BASE_URL");
  if (production && isOpenAIHostedUrl(openAiBaseUrl) && !openAiApiKey) {
    throw new Error(
      "OPENAI_API_KEY is required for api.openai.com when NODE_ENV=production"
    );
  }
  if (production && isOpenAIHostedUrl(sttBaseUrl) && !sttApiKey) {
    throw new Error(
      "STT_API_KEY or OPENAI_API_KEY is required for api.openai.com when NODE_ENV=production"
    );
  }

  const ttsEnabled = parseBoolean(
    env.TTS_ENABLED,
    Boolean(ttsApiKey),
    "TTS_ENABLED"
  );
  if (ttsEnabled) validateEndpoint(ttsBaseUrl, "TTS_BASE_URL");
  if (
    production &&
    ttsEnabled &&
    isOpenAIHostedUrl(ttsBaseUrl) &&
    !ttsApiKey
  ) {
    throw new Error(
      "TTS_API_KEY or OPENAI_API_KEY is required for api.openai.com when TTS_ENABLED=true"
    );
  }

  const ttsFormat = nonEmpty(env.TTS_FORMAT) ?? "mp3";
  const ttsVoice = nonEmpty(env.TTS_VOICE);
  if (!isMetadata(ttsFormat)) throw new Error("TTS_FORMAT must be at most 256 characters");
  if (ttsVoice !== undefined && !isMetadata(ttsVoice)) {
    throw new Error("TTS_VOICE must be at most 256 characters");
  }

  const realtimeSttEnabled = parseBoolean(
    env.STT_REALTIME_ENABLED,
    false,
    "STT_REALTIME_ENABLED"
  );
  if (realtimeSttEnabled && !sttApiKey) {
    throw new Error(
      "STT_REALTIME_ENABLED requires STT_API_KEY or OPENAI_API_KEY"
    );
  }

  const realtimeUrl = nonEmpty(env.STT_REALTIME_URL);
  if (realtimeSttEnabled && realtimeUrl) validateEndpoint(realtimeUrl, "STT_REALTIME_URL", true);

  const realtimeSttDelay = optionalEnum(
    env.STT_REALTIME_DELAY,
    realtimeDelayValues,
    "STT_REALTIME_DELAY"
  );
  const logLevel = optionalEnum(
    env.LOG_LEVEL,
    ["debug", "info", "warn", "error"] as const,
    "LOG_LEVEL"
  ) ?? "info";

  return {
    host: nonEmpty(env.GATEWAY_HOST) ?? "0.0.0.0",
    port,
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    logLevel,
    ttsEnabled,
    ttsFormat,
    ...(ttsVoice ? { ttsVoice } : {}),
    realtimeSttEnabled,
    ...(nonEmpty(env.STT_REALTIME_LANGUAGE)
      ? { realtimeSttLanguage: nonEmpty(env.STT_REALTIME_LANGUAGE) }
      : {}),
    ...(realtimeSttDelay ? { realtimeSttDelay } : {})
  };
}

function validateEndpoint(value: string, name: string, realtime = false): void {
  const url = URL.parse(value);
  const protocols = realtime ? ["ws:", "wss:"] : ["http:", "https:"];
  // URL.search and URL.hash both hide empty delimiters.
  if (
    !url || !protocols.includes(url.protocol) || url.username || url.password ||
    value.includes("#") || (!realtime && value.includes("?"))
  ) {
    throw new Error(`${name} must be a valid ${realtime ? "WebSocket URL" : "HTTP(S) base URL"}`);
  }
}

function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number
): number {
  if (value === undefined || value.trim().length === 0) {
    return fallback;
  }
  const parsed = Number(value);
  if (!/^\d+$/.test(value.trim()) || !Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseBoolean(
  value: string | undefined,
  fallback: boolean,
  name: string
): boolean {
  if (value === undefined || value.trim().length === 0) {
    return fallback;
  }
  value = value.trim();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error(`${name} must be true, false, 1, or 0`);
}

function optionalEnum<const T extends readonly string[]>(
  value: string | undefined,
  choices: T,
  name: string
): T[number] | undefined {
  const normalized = nonEmpty(value);
  if (!normalized) return undefined;
  if (choices.includes(normalized)) return normalized as T[number];
  throw new Error(`${name} must be one of: ${choices.join(", ")}`);
}

function parseAllowedOrigins(value: string | undefined): string[] {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (nonEmpty(value) && !entries.length) {
    throw new Error("ALLOWED_ORIGINS requires at least one origin when set");
  }
  for (const entry of entries) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error("ALLOWED_ORIGINS contains an invalid origin");
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.origin !== entry
    ) {
      throw new Error(
        "ALLOWED_ORIGINS must contain exact http(s) origins without paths"
      );
    }
  }
  return entries;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}
