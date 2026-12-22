# Voice-Quality Benchmark Report Template

Use this template to record comparable voice-turn latency and reliability measurements for OpenGPT Live. Replace every `<placeholder>` with observed values from your run; **do not commit invented numbers or private audio/transcripts**.

## Run Metadata

- **Commit SHA:** `<git rev-parse HEAD>`
- **Date (UTC):** `<YYYY-MM-DD>`
- **Operating system:** `<e.g. Ubuntu 24.04 / macOS 15.x / Windows 11>`
- **Browser & version:** `<e.g. Chromium / Chrome / Firefox + version>`
- **CPU / GPU:** `<model, cores, VRAM if applicable>`
- **Microphone / audio device:** `<device name or virtual loopback>`

## Stack Configuration

- **LLM provider / model:** `<provider / model>`
- **STT provider / model:** `<provider / model>`
- **TTS provider / model:** `<provider / model>`
- **Network / local-runtime conditions:** `<e.g. localhost Docker CPU/GPU, LAN, Wi-Fi RTT, region>`
- **Warm-up policy:** `<number of discarded warm-up turns>`
- **Sample count (`N`):** `<number of measured turns>`

## Voice Latency Summary (ms)

| Metric | Median (p50) | p95 | Sample count (`N`) | Notes |
| --- | --- | --- | --- | --- |
| STT first partial | `<ms>` | `<ms>` | `<N>` | `<notes>` |
| STT final transcript | `<ms>` | `<ms>` | `<N>` | `<notes>` |
| LLM first token | `<ms>` | `<ms>` | `<N>` | `<notes>` |
| TTS first audio | `<ms>` | `<ms>` | `<N>` | `<notes>` |

## Reliability & Limitations

- **Interruption / barge-in count:** `<count / outcome>`
- **Error / timeout count:** `<count / cause>`
- **Known limitations:** `<background noise, cold start, rate limits, browser quirks>`

## Raw Data Attachment Guidance

- Attach anonymized timing CSV/JSON logs (turn index, timestamps, durations, error codes).
- **Do not attach** raw microphone recordings, TTS audio containing sensitive content, or private transcripts.

---

## Synthetic Example (Not Real Measurements)

> **Warning:** The table below uses mocked placeholder values solely to illustrate report formatting. It does not represent real OpenGPT Live benchmark results.

- **Commit SHA:** `0000000` (synthetic)
- **Date (UTC):** `2026-01-01`
- **OS / Browser / Hardware:** `Example OS / Example Browser 0 / Example CPU`
- **Stack:** `mock-llm / mock-stt / mock-tts` (`localhost`, `1` warm-up turn discarded, `N = 5` synthetic turns)

| Metric | Median (p50) | p95 | Sample count (`N`) | Notes |
| --- | --- | --- | --- | --- |
| STT first partial | `100` | `150` | `5` | synthetic |
| STT final transcript | `300` | `420` | `5` | synthetic |
| LLM first token | `250` | `380` | `5` | synthetic |
| TTS first audio | `200` | `310` | `5` | synthetic |

- **Interruptions / errors:** `0` / `0` (synthetic)
