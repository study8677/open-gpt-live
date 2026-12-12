import { setTimeout as delay } from "node:timers/promises";
import { pcm16MonoToWav, type GatewayProviders } from "./gateway.js";

// A quiet tone with a short fade at each end. Never play back the user's input.
function chime(): Buffer {
  const sampleRate = 24_000;
  const samples = sampleRate / 3;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const envelope = Math.sin((Math.PI * i) / samples);
    const tone = Math.sin((2 * Math.PI * 523 * i) / sampleRate);
    pcm.writeInt16LE(Math.round(2400 * tone * envelope), i * 2);
  }
  return pcm16MonoToWav(pcm, sampleRate);
}

export const demoProviders: GatewayProviders = {
  stt: {
    async transcribe(input, options) {
      options?.signal?.throwIfAborted();
      if (!input.data.byteLength) throw new Error("No demo audio received.");
      return { text: "[Demo] Audio received." };
    }
  },
  llm: {
    async *streamText(_messages, options) {
      for (const delta of ["Demo reply", " from your local gateway", " — listen for a chime."]) {
        await delay(180, undefined, { signal: options?.signal });
        yield { delta };
      }
    }
  },
  tts: {
    async *synthesize(_input, options) {
      options?.signal?.throwIfAborted();
      yield { audio: chime(), format: "wav", mimeType: "audio/wav" };
    }
  }
};
