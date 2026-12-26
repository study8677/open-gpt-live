import assert from "node:assert/strict";
import { test } from "vitest";
import { loadGatewayRuntimeConfig } from "./config.js";

test("production config fails fast without the LLM API key", () => {
  assert.throws(
    () => loadGatewayRuntimeConfig({ NODE_ENV: "production" }),
    /OPENAI_API_KEY is required/
  );
});

test("production config allows keyless self-hosted HTTP providers", () => {
  const config = loadGatewayRuntimeConfig({
    NODE_ENV: "production",
    OPENAI_BASE_URL: "http://ollama:11434/v1",
    STT_BASE_URL: "http://speaches:8000/v1",
    TTS_BASE_URL: "http://speaches:8000/v1",
    TTS_ENABLED: "true"
  });

  assert.equal(config.ttsEnabled, true);
  assert.equal(config.realtimeSttEnabled, false);
});

test("production config still requires credentials for hosted OpenAI STT and TTS", () => {
  assert.throws(
    () =>
      loadGatewayRuntimeConfig({
        NODE_ENV: "production",
        OPENAI_BASE_URL: "http://ollama:11434/v1",
        STT_BASE_URL: "https://api.openai.com/v1"
      }),
    /STT_API_KEY or OPENAI_API_KEY is required for api\.openai\.com/
  );

  assert.throws(
    () =>
      loadGatewayRuntimeConfig({
        NODE_ENV: "production",
        OPENAI_BASE_URL: "http://ollama:11434/v1",
        STT_BASE_URL: "http://speaches:8000/v1",
        TTS_BASE_URL: "https://api.openai.com/v1",
        TTS_ENABLED: "true"
      }),
    /TTS_API_KEY or OPENAI_API_KEY is required for api\.openai\.com/
  );
});

test("runtime config parses realtime STT, text-only TTS, and origins", () => {
  const config = loadGatewayRuntimeConfig({
    NODE_ENV: "production",
    OPENAI_API_KEY: "test-key",
    GATEWAY_PORT: "9000",
    ALLOWED_ORIGINS: "https://one.example, https://two.example",
    TTS_ENABLED: "false",
    STT_REALTIME_ENABLED: "true",
    STT_REALTIME_LANGUAGE: "zh",
    STT_REALTIME_DELAY: "low"
  });

  assert.equal(config.port, 9000);
  assert.deepEqual(config.allowedOrigins, [
    "https://one.example",
    "https://two.example"
  ]);
  assert.equal(config.ttsEnabled, false);
  assert.equal(config.realtimeSttEnabled, true);
  assert.equal(config.realtimeSttLanguage, "zh");
  assert.equal(config.realtimeSttDelay, "low");
});

test("runtime config rejects invalid boolean and realtime delay values", () => {
  assert.throws(
    () =>
      loadGatewayRuntimeConfig({
        OPENAI_API_KEY: "test-key",
        TTS_ENABLED: "sometimes"
      }),
    /TTS_ENABLED must be true/
  );
  assert.throws(
    () =>
      loadGatewayRuntimeConfig({
        OPENAI_API_KEY: "test-key",
        STT_REALTIME_DELAY: "fastest"
      }),
    /STT_REALTIME_DELAY must be one of/
  );
  assert.throws(
    () =>
      loadGatewayRuntimeConfig({
        OPENAI_API_KEY: "test-key",
        ALLOWED_ORIGINS: "https://example.com/application"
      }),
    /exact http\(s\) origins without paths/
  );
});

test("defaults survive blank values, and padded values are normalized consistently", () => {
  assert.deepEqual(loadGatewayRuntimeConfig({
    GATEWAY_PORT: " ", GATEWAY_HOST: "\t", TTS_ENABLED: " ", TTS_FORMAT: "",
    OPENAI_API_KEY: " ", ALLOWED_ORIGINS: " ", LOG_LEVEL: ""
  }), {
    host: "0.0.0.0", port: 8787, ttsEnabled: false, ttsFormat: "mp3",
    allowedOrigins: [], logLevel: "info", realtimeSttEnabled: false
  });
  const config = loadGatewayRuntimeConfig({
    GATEWAY_PORT: " 0 ", GATEWAY_HOST: " localhost ", OPENAI_API_KEY: " test ",
    STT_REALTIME_ENABLED: " 1 ", STT_REALTIME_LANGUAGE: " zh ",
    TTS_ENABLED: " false ", TTS_VOICE: " alloy ", LOG_LEVEL: " warn "
  });
  assert.equal(config.host, "localhost");
  assert.equal(config.port, 0);
  assert.equal(config.realtimeSttEnabled, true);
  assert.equal(config.realtimeSttLanguage, "zh");
  assert.equal(config.ttsVoice, "alloy");
  assert.equal(config.ttsEnabled, false);
  assert.equal(config.logLevel, "warn");
  assert.equal(loadGatewayRuntimeConfig({ GATEWAY_PORT: "65535" }).port, 65535);
  assert.equal(loadGatewayRuntimeConfig({ OPENAI_API_KEY: "key" }).ttsEnabled, true);
});

test.each(["-1", "65536", "1.2", "NaN", "Infinity", "1e3", "0x10", "+2"])(
  "rejects non-decimal or out-of-range port %s", (GATEWAY_PORT) => {
    assert.throws(() => loadGatewayRuntimeConfig({ GATEWAY_PORT }), /GATEWAY_PORT/);
  }
);

test("rejects malformed origins, endpoints and log levels without echoing credentials", () => {
  for (const [key, value] of [
    ["ALLOWED_ORIGINS", " , "], ["ALLOWED_ORIGINS", "https://user:private@host"],
    ["ALLOWED_ORIGINS", "bad"], ["LOG_LEVEL", "verbose"],
    ["STT_REALTIME_URL", "https://host"], ["OPENAI_BASE_URL", "not a URL"],
    ["OPENAI_BASE_URL", "http://host/v1?"], ["STT_BASE_URL", "http://host/v1#"],
    ["STT_REALTIME_URL", "wss://host/realtime#"],
    ["TTS_FORMAT", "x".repeat(257)], ["TTS_VOICE", "x".repeat(257)],
    ["STT_BASE_URL", "file:///tmp"], ["TTS_BASE_URL", "https://host/v1?key=private"]
  ]) {
    assert.throws(() => loadGatewayRuntimeConfig({
      OPENAI_API_KEY: "key", STT_REALTIME_ENABLED: "true", [key]: value
    }), (error: Error) => error.message.includes(key) && !error.message.includes("private"));
  }
});

test("blank credentials never enable realtime STT or satisfy hosted production defaults", () => {
  assert.throws(() => loadGatewayRuntimeConfig({
    STT_REALTIME_ENABLED: " true ", STT_API_KEY: " ", OPENAI_API_KEY: ""
  }), /requires STT_API_KEY/);
  assert.throws(() => loadGatewayRuntimeConfig({
    NODE_ENV: " production ", OPENAI_BASE_URL: " https://api.openai.com./v1 ", OPENAI_API_KEY: " "
  }), /OPENAI_API_KEY is required/);
});

test("supports realtime queries and trims TTS metadata before applying the limit", () => {
  const value = "x".repeat(256);
  const config = loadGatewayRuntimeConfig({
    STT_API_KEY: "key", STT_REALTIME_ENABLED: "true",
    STT_REALTIME_URL: "wss://host/realtime?model=custom",
    TTS_VOICE: ` ${value} `, TTS_FORMAT: ` ${value} `
  });
  assert.equal(config.ttsVoice, value);
  assert.equal(config.ttsFormat, value);
});
