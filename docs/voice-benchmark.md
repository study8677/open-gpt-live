# Voice latency report template

Copy the report below for one commit, device, provider combination and input mode.
Use separate reports for push-to-talk, batch Live Mode and Realtime Live Mode.
Label simulations and cold starts separately. Leave unavailable metrics blank.

## Run details

| Field | Value |
| --- | --- |
| Date, time and time zone | |
| Commit SHA and any local changes | |
| OS, browser and exact versions | |
| CPU, GPU, memory and acceleration | |
| Microphone or synthetic source, headset or speakers, gain and room noise | |
| Input mode, audio format and sample rate, capture path, VAD overrides | |
| STT provider, model, language, streaming or batch, fallback count | |
| LLM provider and model | |
| TTS provider, model, voice and format | |
| Network path, region and round-trip time, or local runtime, device and model residency | |
| Workload, languages, utterance lengths, concurrency and repetitions | |
| Warm-up policy, excluded warm-ups and reasons | |
| Attempted turns after warm-up, completed turns, interruptions, errors and timeouts | |
| Limitations and any changes from the comparison run | |

## Browser measurements

Use the **Latency** panel after each turn. The [browser clock definitions](../apps/web/lib/latency-metrics.ts)
differ from Gateway provider timings. For example, first audio uses the browser
`playing` event. It includes buffering and any autoplay delay. It cannot measure
the physical sound reaching a listener.

| Metric | From → to | Valid samples | Median (ms) | p95 (ms) |
| --- | --- | ---: | ---: | ---: |
| STT first partial | Speech start → first partial transcript | | | |
| Final transcript | Speech end → final transcript | | | |
| LLM first token | Final transcript → first text delta | | | |
| TTS first audio | First text delta → first playback | | | |
| Speech end → audio | Speech end → first playback | | | |

- Use completed voice turns for the table. Count errors and interruptions separately.
  For each metric, exclude missing marks (`—` in the UI) and report its own sample count.
  A short batch turn may never emit a partial. Never replace a missing mark with zero.
- Sort each metric's observations. Use the middle value or the mean of the two
  middle values for the median. For p95 use the value at one-based rank
  `ceil(0.95 × n)`. Flag small samples where this selects the maximum.
- Report manual playback, interrupted playback, retries and fallback paths separately.
  Keep measurements from the Gateway logs in a separate table with their own clock definitions.
- Link a sanitized CSV or JSON attachment with one row per attempt, including failures.
  Use fresh row numbers. Strip speech, recordings, transcripts, prompts, credentials,
  network addresses, personal device names and session or request IDs.

## Synthetic example, for schema only

One mock turn from the local Firefox smoke run used a generated tone and a
fixed reply with a built-in delay. These are the observed UI fields for that
single simulated turn. They say nothing about model or microphone performance.

```json
{
  "row": 1,
  "source": "synthetic-demo",
  "mode": "live",
  "status": "completed",
  "sttFirstPartialMs": null,
  "sttFinalMs": 2,
  "llmFirstDeltaMs": 181,
  "ttsFirstAudioMs": 371,
  "speechEndToFirstAudioMs": 554
}
```

Start with the [Live Mode smoke checklist](live-mode-smoke-test.md) and
record [browser limitations](browser-support.md) before comparing configurations.
