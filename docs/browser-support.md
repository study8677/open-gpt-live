# Browser Support

## Verified baseline

The current local browser smoke test targets Chromium. The production build, WebSocket connection, text input, reconnect UI, and responsive layout were manually exercised there; synthetic-audio demo checks in headless Chromium (147.0.7727.15) and the optional Firefox check below cover simulated voice paths (`pnpm demo` with a Web Audio oscillator) without replacing physical-microphone verification.

The audio paths depend on browser APIs:

| Capability | Primary path | Fallback |
| --- | --- | --- |
| Live PCM capture | `AudioWorklet` | `ScriptProcessorNode` |
| Push-to-talk | `MediaRecorder` with WebM/Opus | Browser-selected MediaRecorder MIME type |
| Playback | `HTMLAudioElement` and Object URLs | Manual play button when autoplay is blocked |
| Microphone | `navigator.mediaDevices.getUserMedia` | Text input remains available |

## Browser expectations

- Chrome: recommended and used for the current local verification.
- Edge: expected to follow the Chromium path, but should be included in release smoke testing.
- Safari: requires manual verification of MediaRecorder MIME support, AudioWorklet behavior, autoplay, and microphone permissions before claiming support.
- Firefox: the synthetic smoke results below cover capture and transport. Real microphone and provider compatibility remain unverified.

The UI automatically falls back to text input when microphone capture is unavailable. Unsupported or unverified browsers are not advertised as fully supported.

If the connection fails while sending a text message, the composer keeps the draft,
returns focus to the input, and announces the error. Use Send to retry after
reconnection. The app never resends the draft automatically.

## Firefox smoke results

On 2026-12-13, Playwright 1.66.0 ran its bundled Firefox 162.0 headless
on macOS 15.5, Apple silicon. The [optional test](../scripts/firefox-smoke.mjs)
used the actual web app and local Gateway. A Web Audio oscillator supplied
the microphone stream. The demo substituted a fixed transcript, a streamed
reply and a generated WAV tone for the three providers.

| Path | Result | Evidence or remaining work |
| --- | --- | --- |
| Text and playback | Pass | Sending a message streamed the demo reply and playback reached `ended`. |
| Push-to-talk | Pass after fix | Holding a stationary pointer through the status change sent nonempty `audio/webm;codecs=opus` chunks and released the track. |
| Live Mode | Pass with synthetic input | Calibration reached idle. The tone triggered speaking and a reply. AudioWorklet sent 24 kHz PCM, with no ScriptProcessor fallback. |
| Reconnect | Pass | Closing the browser socket released capture. A new session started and completed another Live turn. |
| Permission denial | Pass in simulation | A synthetic `NotAllowedError` showed the permission message. Text and playback still worked. |
| Digital silence | Pass after fix | With zero gain the earlier build stayed at 0%. The updated test verified that capture stops, retry with signal completes a Live turn, and the text action focuses the composer and allows another turn. |
| Physical microphone, real permission dialog, speaker echo, speech accuracy and timing | Not tested | Repeat the [device checklist](live-mode-smoke-test.md) on stock Firefox with a real provider. |
| Blocked autoplay, fallback processor, long turns, barge-in and provider restart | Not tested | Record these separately before expanding the support claim. |

The original push-to-talk regression was visible at 1280 × 720. Send a text
message, press and hold **Hold to Talk** and keep the pointer still. The
status notice moved the button down, causing a pointer-leave event that
cancelled capture before release. The button now captures the pointer
through release or cancellation.

With the **Hold to Talk** button focused, press and hold Space to record and
release it to finish. Moving focus away also releases the hold. If you release
or move focus before microphone permission resolves, that hold won't start
recording. Space still types normally in the message composer.

### Reproduce without a provider key

Start `pnpm demo` from an installed checkout. In a second terminal at the
repository root, install the optional browser tooling in a temporary folder.
These downloads require network access. The smoke run targets loopback only.

```bash
scratch=$(mktemp -d)
cp scripts/firefox-smoke.mjs "$scratch/"
(
  cd "$scratch" || exit 1
  export PLAYWRIGHT_BROWSERS_PATH="$PWD/browsers"
  npm install --prefix . --no-save playwright@1.66.0 &&
    ./node_modules/.bin/playwright install firefox &&
    node firefox-smoke.mjs
)
```

For a physical-device run, record OS and browser versions, microphone type,
capture path, actual MediaRecorder MIME type, and pass, fail or untested for
each row. Include minimal reproduction steps for failures. Keep recordings,
transcripts, keys and identifying details out of public reports.

## Known audio limitations

- Adaptive RMS VAD calibrates and follows gradual room-noise changes, but it cannot classify human voice as accurately as a model-backed detector.
- A 400 ms PCM pre-roll reduces clipped first syllables but does not replace acoustic echo cancellation.
- TTS playback raises the VAD threshold and briefly suppresses new starts after playback; loud speakers can still cause false barge-in.
- Browser autoplay rules may require one explicit click before spoken replies can play.

Wait for the one-second calibration state to finish before speaking. Use headphones when evaluating turn detection separately from echo behavior.
