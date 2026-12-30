import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  OpenAILLMProvider,
  OpenAITTSProvider,
  OpenAIWhisperProvider,
  isOpenAIHostedUrl
} from "./index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("recognizes only the hosted OpenAI API as credential-required", () => {
  assert.equal(isOpenAIHostedUrl("https://api.openai.com/v1"), true);
  assert.equal(isOpenAIHostedUrl("https://API.OPENAI.COM/v1/"), true);
  assert.equal(isOpenAIHostedUrl("http://ollama:11434/v1"), false);
  assert.equal(isOpenAIHostedUrl("http://speaches:8000/v1"), false);
  assert.equal(isOpenAIHostedUrl("not a URL"), true);
});

test("hosted OpenAI adapters still reject missing credentials", async () => {
  stubEmptyProviderKeys();
  const llm = new OpenAILLMProvider({ apiKey: "", baseUrl: "https://api.openai.com/v1" });
  await assert.rejects(
    async () => {
      for await (const _chunk of llm.streamText([{ role: "user", content: "hi" }])) {
        // The iterator must be advanced before an async generator executes.
      }
    },
    /OPENAI_API_KEY is required/
  );

  const stt = new OpenAIWhisperProvider({
    apiKey: "",
    baseUrl: "https://api.openai.com/v1"
  });
  await assert.rejects(
    stt.transcribe({ data: new Uint8Array([1]), mimeType: "audio/wav" }),
    /STT_API_KEY or OPENAI_API_KEY is required/
  );

  const tts = new OpenAITTSProvider({
    apiKey: "",
    baseUrl: "https://api.openai.com/v1"
  });
  await assert.rejects(
    async () => {
      for await (const _chunk of tts.synthesize({ text: "hi" })) {
        // The iterator must be advanced before an async generator executes.
      }
    },
    /TTS_API_KEY or OPENAI_API_KEY is required/
  );
});

test("keyless self-hosted adapters omit Authorization and preserve OpenAI contracts", async () => {
  stubEmptyProviderKeys();
  const requests: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      requests.push({ url, init });

      if (url.endsWith("/chat/completions")) {
        return new Response(
          'data: {"choices":[{"delta":{"content":"local"}}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (url.endsWith("/audio/transcriptions")) {
        return Response.json({ text: "local transcript" });
      }
      if (url.endsWith("/audio/speech")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" }
        });
      }
      return new Response("not found", { status: 404 });
    })
  );

  const llm = new OpenAILLMProvider({
    apiKey: "",
    baseUrl: "http://ollama:11434/v1",
    model: "qwen2.5:1.5b"
  });
  const deltas: string[] = [];
  for await (const chunk of llm.streamText([{ role: "user", content: "hi" }])) {
    deltas.push(chunk.delta);
  }
  assert.deepEqual(deltas, ["local"]);

  const stt = new OpenAIWhisperProvider({
    apiKey: "",
    baseUrl: "http://speaches:8000/v1",
    model: "Systran/faster-whisper-small"
  });
  assert.deepEqual(
    await stt.transcribe({
      data: new Uint8Array([82, 73, 70, 70]),
      mimeType: "audio/wav",
      filename: "turn.wav"
    }),
    { text: "local transcript" }
  );

  const tts = new OpenAITTSProvider({
    apiKey: "",
    baseUrl: "http://speaches:8000/v1",
    model: "speaches-ai/Kokoro-82M-v1.0-ONNX",
    voice: "zf_xiaobei",
    format: "mp3"
  });
  assert.equal(tts.configured, true);
  const audio: number[] = [];
  for await (const chunk of tts.synthesize({ text: "你好" })) {
    audio.push(...chunk.audio);
    assert.equal(chunk.mimeType, "audio/mpeg");
  }
  assert.deepEqual(audio, [1, 2, 3]);

  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(new Headers(request.init.headers).has("Authorization"), false);
  }

  const sttBody = requests[1]?.init.body;
  assert.ok(sttBody instanceof FormData);
  assert.equal(sttBody.get("model"), "Systran/faster-whisper-small");
  assert.ok(sttBody.get("file") instanceof Blob);

  const ttsBody = JSON.parse(String(requests[2]?.init.body)) as Record<string, unknown>;
  assert.deepEqual(ttsBody, {
    model: "speaches-ai/Kokoro-82M-v1.0-ONNX",
    input: "你好",
    voice: "zf_xiaobei",
    response_format: "mp3"
  });
});

const messages = [{ role: "user" as const, content: "hello" }];

async function readChat(llm: OpenAILLMProvider, signal?: AbortSignal): Promise<string[]> {
  const deltas: string[] = [];
  for await (const { delta } of llm.streamText(messages, { signal })) {
    deltas.push(delta);
  }
  return deltas;
}

test("hosted chat streams Luna text deltas and forwards cancellation", async () => {
  vi.stubEnv("OPENAI_BASE_URL", "https://API.OPENAI.COM/v1/");
  vi.stubEnv("OPENAI_MODEL", "");
  const controller = new AbortController();
  const fetchChat = vi.fn(async (url: string, init: RequestInit) => {
    assert.equal(url, "https://API.OPENAI.COM/v1/chat/completions");
    assert.equal(init.signal, controller.signal);
    assert.deepEqual(JSON.parse(String(init.body)), {
      model: "gpt-6-luna",
      messages,
      stream: true,
      reasoning_effort: "none"
    });
    return new Response(
      'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"!"}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n'
    );
  });
  vi.stubGlobal("fetch", fetchChat);
  const llm = new OpenAILLMProvider({ apiKey: "fixture" });
  assert.deepEqual(await readChat(llm, controller.signal), ["Hi", "!"]);
  assert.equal(fetchChat.mock.calls.length, 1);
});

test("chat preserves explicit models and compatible endpoints omit hosted options", async () => {
  vi.stubEnv("OPENAI_BASE_URL", "https://api.openai.com/v1");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("OPENAI_MODEL", "environment-model");
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return new Response("data: [DONE]\n\n");
  });
  const local = "http://ollama:11434/v1";
  await readChat(new OpenAILLMProvider({ apiKey: "fixture" }));
  await readChat(new OpenAILLMProvider({ apiKey: "fixture", model: "explicit-model" }));
  await readChat(new OpenAILLMProvider({ baseUrl: local, model: "gpt-6-luna" }));
  vi.stubEnv("OPENAI_MODEL", " ");
  await readChat(new OpenAILLMProvider({ baseUrl: local }));
  assert.deepEqual(requests, ["environment-model", "explicit-model", "gpt-6-luna", "gpt-4o-mini"]
    .map(model => ({ model, messages, stream: true })));
});

test("a cancelled chat, HTTP error or malformed stream does not break the next turn", async () => {
  vi.stubEnv("OPENAI_BASE_URL", "");
  vi.stubEnv("OPENAI_MODEL", "");
  const llm = new OpenAILLMProvider({ apiKey: "fixture" });
  const controller = new AbortController();
  const fetchChat = vi.fn()
    .mockImplementationOnce((_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(stream) {
        init.signal?.addEventListener("abort", () => stream.error(init.signal?.reason));
        stream.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
      }
    })))
    .mockResolvedValueOnce(new Response("busy", { status: 429 }))
    .mockResolvedValueOnce(new Response("data: {broken}\n\n"))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"next"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal("fetch", fetchChat);
  const turn = llm.streamText(messages, { signal: controller.signal })[Symbol.asyncIterator]();
  assert.deepEqual((await turn.next()).value, { delta: "first" });
  controller.abort();
  assert.equal((await turn.next()).done, true);
  await assert.rejects(readChat(llm), /API error 429: busy/);
  await assert.rejects(readChat(llm), SyntaxError);
  assert.deepEqual(await readChat(llm), ["next"]);
});

function stubEmptyProviderKeys(): void {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("STT_API_KEY", "");
  vi.stubEnv("TTS_API_KEY", "");
}
