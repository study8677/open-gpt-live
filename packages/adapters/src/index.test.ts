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
    return new Response(event("ok") + "\n\ndata: [DONE]\n\n");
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
  await assert.rejects(readChat(llm), { message: "OpenAI-compatible API error 429" });
  await assert.rejects(readChat(llm), { message: "OpenAI-compatible API returned invalid SSE JSON" });
  assert.deepEqual(await readChat(llm), ["next"]);
});

function stubEmptyProviderKeys(): void {
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("STT_API_KEY", "");
  vi.stubEnv("TTS_API_KEY", "");
}

const config = { apiKey: " test-key ", baseUrl: " http://local.test/v1/// " };
const input = { data: new Uint8Array([9, 1, 2, 8]).subarray(1, 3), mimeType: "audio/mp4" };
const llm = new OpenAILLMProvider(config);
const stt = new OpenAIWhisperProvider(config);
const tts = new OpenAITTSProvider({ ...config, voice: "default", format: "wav" });

async function collect<T>(source: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

function mockResponse(response: Response) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => response);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function byteStream(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  });
}

const event = (content: unknown) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] });

test.each(["\n", "\r", "\r\n"])("SSE handles single-byte fragments and line ending %j", async (newline) => {
  const body = byteStream([
    ": comment", "event: message", 'data: {"choices":', ': ping',
    'data:[{"delta":{"content":"中文🌍"}}]}', "", "data:", "",
    event(""), "", event(null), "", "data: {\"choices\":[]}", "",
    event(" "), "", event("last")
  ].join(newline));
  mockResponse(new Response(body));
  assert.deepEqual(await collect(llm.streamText([])), [
    { delta: "中文🌍" }, { delta: " " }, { delta: "last" }
  ]);
  assert.equal(body.locked, false);
});

test("SSE accepts a null error field but rejects non-null errors even with a delta", async () => {
  const frame = (error: unknown) => new Response("data: " + JSON.stringify({
    choices: [{ delta: { content: "ok" } }], error
  }) + "\n\n");
  mockResponse(frame(null));
  assert.deepEqual(await collect(llm.streamText([])), [{ delta: "ok" }]);
  for (const error of [{ message: "failed" }, false, ""]) {
    mockResponse(frame(error));
    await assert.rejects(collect(llm.streamText([])), /invalid stream event/);
  }
});

test("DONE cancels an open response and ignores trailing data", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(event("ok") + "\n\ndata: [DONE]\n\ndata: bad\n\n"));
    },
    cancel
  });
  mockResponse(new Response(body));
  assert.deepEqual(await collect(llm.streamText([])), [{ delta: "ok" }]);
  assert.equal(cancel.mock.calls.length, 1);
  assert.equal(body.locked, false);
});

test("HTTP success with no usable streamed reply fails without exposing provider output", async () => {
  for (const body of [
    "", '{"error":{"message":"private"}}', "<html>private</html>", ": ping\n\n",
    'data: {"choices":[]}\n\ndata: [DONE]\n\n'
  ]) {
    const response = new Response(body);
    mockResponse(response);
    await assert.rejects(collect(llm.streamText([])), (error: Error) =>
      /no text/.test(error.message) && !error.message.includes("private"));
    assert.equal(response.body?.locked, false);
  }
});

test("malformed choices cannot silently truncate a partially streamed reply", async () => {
  for (const choices of [{}, [null], [{ delta: "private" }]]) {
    mockResponse(new Response(event("prefix") + "\n\ndata: " + JSON.stringify({ choices })));
    await assert.rejects(collect(llm.streamText([])), /invalid stream event/);
  }
});

test.each(["data: {secret", "data: null", 'data: {"error":"secret"}', event(42)])(
  "malformed SSE fails without disclosing data (%s)", async (line) => {
    const response = new Response(line + "\n\n");
    mockResponse(response);
    await assert.rejects(collect(llm.streamText([])), (error: Error) =>
      /invalid/.test(error.message) && !error.message.includes("secret"));
    assert.equal(response.body?.locked, false);
  }
);

for (const [name, run] of [
  ["LLM", (signal?: AbortSignal) => collect(llm.streamText([], { signal }))],
  ["STT", (signal?: AbortSignal) => stt.transcribe(input, { signal })],
  ["TTS", (signal?: AbortSignal) => collect(tts.synthesize({ text: "hi" }, { signal }))]
] as const) {
  test(`${name} rejects missing bodies and discards potentially sensitive HTTP errors`, async () => {
    mockResponse(new Response(null));
    await assert.rejects(run(), /no response body/);
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("secret".repeat(10000)));
      },
      cancel
    });
    mockResponse(new Response(body, { status: 429 }));
    await assert.rejects(run(), (error: Error) =>
      error.message.endsWith("429") && !error.message.includes("secret") && error.message.length < 100);
    assert.equal(cancel.mock.calls.length, 1);
  });

  test(`${name} propagates cancellation even when the transport ignores abort`, async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    let ready!: () => void;
    const reading = new Promise<void>((resolve) => { ready = resolve; });
    const body = new ReadableStream({ pull: ready, cancel }, { highWaterMark: 0 });
    const fetch = mockResponse(new Response(body));
    const result = run(controller.signal);
    await reading;
    assert.equal(fetch.mock.calls[0][1].signal, controller.signal);
    controller.abort();
    if (name === "STT") await assert.rejects(result, { name: "AbortError" });
    else assert.deepEqual(await result, []);
    assert.equal(cancel.mock.calls.length, 1);
    assert.equal(body.locked, false);
    await assert.rejects(run(controller.signal), { name: "AbortError" });
    assert.equal(fetch.mock.calls.length, 1);
  });

  test(`${name} propagates mid-body transport failure and releases the reader`, async () => {
    const body = new ReadableStream({ pull(controller) { controller.error(new Error("offline")); } });
    mockResponse(new Response(body));
    await assert.rejects(run(), /offline/);
    assert.equal(body.locked, false);
  });
}

test("STT multipart serializes the exact audio view, filename, model and generated boundary", async () => {
  const fetch = mockResponse(new Response(byteStream('{"text":"你好"}')));
  const provider = new OpenAIWhisperProvider({ ...config, model: "test-model" });
  assert.deepEqual(await provider.transcribe(input), { text: "你好" });
  const [url, init] = fetch.mock.calls[0];
  assert.equal(url, "http://local.test/v1/audio/transcriptions");
  const request = new Request(url, init);
  assert.equal(request.headers.get("authorization"), "Bearer test-key");
  assert.match(request.headers.get("content-type")!, /^multipart\/form-data; boundary=.+/);
  const form = await request.formData();
  assert.equal(form.get("model"), "test-model");
  const file = form.get("file");
  assert.ok(file instanceof File);
  assert.equal(file.name, "recording.mp4");
  assert.equal(file.type, input.mimeType);
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2]);
});

test("STT rejects empty input, malformed responses and empty transcripts", async () => {
  const fetch = mockResponse(new Response(""));
  await assert.rejects(stt.transcribe({ ...input, data: new Uint8Array() }), /non-empty audio/);
  assert.equal(fetch.mock.calls.length, 0);
  for (const json of ["", "{", "null", "{}", '{"text":2}', '{"text":" "}']) {
    mockResponse(new Response(json));
    await assert.rejects(stt.transcribe(input), /invalid JSON|no text/);
  }
});

test("STT never treats an error response containing text as a transcript", async () => {
  mockResponse(Response.json({ text: "private", error: { message: "private" } }));
  await assert.rejects(stt.transcribe(input), (error: Error) =>
    /invalid/.test(error.message) && !error.message.includes("private"));
  mockResponse(Response.json({ text: "actual", error: null }));
  assert.deepEqual(await stt.transcribe(input), { text: "actual" });
});

test("TTS uses override or configured options and rejects empty or non-audio payloads", async () => {
  for (const [voice, format, mimeType] of [
    ["", "", "audio/wav"], ["v", "opus", "audio/ogg; codecs=opus"], ["v", "pcm", "audio/pcm"],
    ["v", "aac", "audio/aac"], ["v", "flac", "audio/flac"]
  ]) {
    const fetch = mockResponse(new Response(byteStream("ab")));
    const chunks = await collect(tts.synthesize({ text: "hi", voice, format, sampleRate: 24000 }));
    assert.deepEqual(chunks.map((chunk) => [...chunk.audio]), [[97], [98]]);
    assert.equal(chunks[0].mimeType, mimeType);
    assert.equal(chunks[0].sampleRate, 24000);
    const body = JSON.parse(String(fetch.mock.calls[0][1].body));
    assert.equal(body.voice, voice || "default");
    assert.equal(body.response_format, format || "wav");
  }
  mockResponse(Response.json({ error: "whoops" }));
  await assert.rejects(collect(tts.synthesize({ text: "hi" })), /non-audio/);
  mockResponse(new Response(new Uint8Array()));
  await assert.rejects(collect(tts.synthesize({ text: "hi" })), /empty audio/);
  await assert.rejects(collect(tts.synthesize({ text: " " })), /non-empty text/);
});

test("aborting after the first delta drops buffered events", async () => {
  const controller = new AbortController();
  mockResponse(new Response(event("a") + "\n\n" + event("b") + "\n\n"));
  const iterator = llm.streamText([], { signal: controller.signal })[Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value, { delta: "a" });
  controller.abort();
  assert.equal((await iterator.next()).done, true);
});

test("adjacent complete data lines from compatible servers remain separate", async () => {
  mockResponse(new Response([event("a"), ": ignore", event("b"), "data: [DONE]", "", ""].join("\n")));
  assert.deepEqual(await collect(llm.streamText([])), [{ delta: "a" }, { delta: "b" }]);
});

test("abort or early consumer return releases a suspended TTS reader", async () => {
  for (const mode of ["abort", "return"]) {
    const controller = new AbortController();
    const cancel = vi.fn(async () => { throw new Error("cancel failed"); });
    const body = new ReadableStream({
      start(stream) { stream.enqueue(Uint8Array.of(1, 2)); },
      cancel
    });
    mockResponse(new Response(body));
    const iterator = tts.synthesize({ text: "a" }, { signal: controller.signal })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).done, false);
    if (mode === "abort") controller.abort();
    else await iterator.return!();
    assert.equal(body.locked, false);
    assert.equal(cancel.mock.calls.length, 1);
    assert.equal((await iterator.next()).done, true);
  }
});

test("oversized SSE events and batch responses are cancelled before JSON parsing", async () => {
  const huge = "a".repeat(4 * 1024 * 1024 + 1);
  mockResponse(new Response("data: " + huge));
  await assert.rejects(collect(llm.streamText([])), /too large/);
  mockResponse(new Response(huge));
  await assert.rejects(stt.transcribe(input), /too large/);
});
