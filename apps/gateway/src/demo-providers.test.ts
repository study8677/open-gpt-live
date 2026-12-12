import assert from "node:assert/strict";
import { test } from "vitest";
import { demoProviders } from "./demo-providers.js";

test("demo returns a fixed transcript, streamed response and WAV without echoing input", async () => {
  const { stt, llm, tts } = demoProviders;
  const input = { data: new Uint8Array([1, 2]), mimeType: "audio/webm" };
  assert.deepEqual(await stt.transcribe(input), { text: "[Demo] Audio received." });
  await assert.rejects(stt.transcribe({ ...input, data: new Uint8Array() }), /No demo audio/);
  const messages = [{ role: "user", content: "private" }] as const;
  const chunks = [];
  for await (const { delta } of llm.streamText([...messages])) chunks.push(delta);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(""), "Demo reply from your local gateway — listen for a chime.");
  assert.ok(tts);
  const tones = [];
  for await (const chunk of tts.synthesize({ text: "private" })) {
    assert.equal(chunk.mimeType, "audio/wav");
    const wav = Buffer.from(chunk.audio);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(wav.readUInt32LE(40), wav.byteLength - 44);
    tones.push(wav);
  }
  assert.equal(tones.length, 1);
});

test("demo cancels pending text immediately", async () => {
  const controller = new AbortController();
  const stream = demoProviders.llm.streamText([], { signal: controller.signal });
  const next = stream[Symbol.asyncIterator]().next();
  controller.abort();
  await assert.rejects(next, { name: "AbortError" });
});
