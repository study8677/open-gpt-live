// Optional local check. See docs/browser-support.md for isolated setup.
// No physical microphone, provider credentials or transcript logging.
import assert from "node:assert/strict";
import { firefox } from "playwright";

const url = "http://127.0.0.1:3399";
const health = await fetch("http://127.0.0.1:8799/healthz");
assert.equal((await health.json()).demo, true, "Start pnpm demo first");
const browser = await firefox.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(12_000);
  const formats = new Set();
  let textFrames = 0;
  page.on("websocket", (socket) => {
    if (!socket.url().startsWith("ws://127.0.0.1:8799/")) return;
    socket.on("framesent", ({ payload }) => {
      const message = JSON.parse(payload);
      if (message.type === "user.text") textFrames++;
      if (message.type === "audio.chunk" && message.chunk) formats.add(message.mimeType);
    });
  });
  await page.addInitScript(() => {
    const smoke = window.smoke = { tracks: [], ended: 0, worklets: 0, fallbacks: 0 };
    const WebSocketBase = window.WebSocket;
    window.WebSocket = class extends WebSocketBase {
      constructor(...args) {
        super(...args);
        if (this.url === "ws://127.0.0.1:8799/") smoke.gateway = this;
      }
    };
    const WorkletBase = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends WorkletBase {
      constructor(...args) {
        super(...args);
        smoke.worklets++;
      }
    };
    const fallback = AudioContext.prototype.createScriptProcessor;
    AudioContext.prototype.createScriptProcessor = function (...args) {
      smoke.fallbacks++;
      return fallback.apply(this, args);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener("ended", () => smoke.ended++, { once: true });
      return play.call(this);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      if (smoke.deny) throw new DOMException("Denied", "NotAllowedError");
      const context = new AudioContext();
      await context.resume();
      const destination = context.createMediaStreamDestination();
      const source = context.createOscillator();
      source.frequency.value = 650;
      const gain = context.createGain();
      // A nonzero floor keeps the synthetic track active during calibration.
      gain.gain.value = smoke.silent ? 0 : 0.0003;
      source.connect(gain);
      gain.connect(destination);
      source.start();
      smoke.pulse = () => {
        gain.gain.value = 0.22;
        setTimeout(() => { gain.gain.value = 0.0003; }, 950);
      };
      smoke.tracks.push(...destination.stream.getTracks());
      return destination.stream;
    };
  });

  const button = (name) => page.getByRole("button", { name, exact: true });
  const waitForPlayback = (count) => page.waitForFunction(
    (n) => window.smoke.ended >= n, count
  );
  const textTurn = async () => {
    await page.getByRole("textbox").fill("demo");
    await button("Send").click();
  };
  const liveTurn = async (start = "Live experimental") => {
    await button(start).click();
    await page.waitForFunction(() => document.querySelector(".vadPanel dd")?.textContent === "idle");
    await page.evaluate(() => window.smoke.pulse());
    await page.waitForFunction(() => document.querySelector(".vadPanel dd")?.textContent === "speaking");
  };
  const tracksReleased = () => page.waitForFunction(
    () => window.smoke.tracks.every((track) => track.readyState === "ended")
  );

  await page.goto(url);
  await page.getByText("Local demo", { exact: true }).waitFor();
  await page.locator(".status.connected").waitFor();
  const draft = "  demo  ";
  const composer = page.getByRole("textbox");
  await composer.fill(draft);
  for (const failure of ["closing", "throw"]) {
    await page.evaluate((failure) => {
      const socket = window.smoke.gateway;
      if (failure === "closing") {
        Object.defineProperty(socket, "readyState", { configurable: true, value: WebSocket.CLOSING });
      } else {
        socket.send = () => { throw new Error("simulated send failure"); };
      }
    }, failure);
    await button("Send").click();
    await page.getByText("The message was not sent because the gateway disconnected.", { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), draft);
    assert.equal(await page.locator(".messages article").count(), 0);
    await page.evaluate(() => {
      delete window.smoke.gateway.readyState;
      delete window.smoke.gateway.send;
    });
  }
  assert.equal(textFrames, 0);
  await button("Send").click();
  await waitForPlayback(1);
  assert.equal(textFrames, 1);
  assert.equal(await composer.inputValue(), "");
  assert.equal(await page.locator(".messages .user p").innerText(), draft.trim());
  assert.equal(await page.locator(".messages .assistant").count(), 1);
  console.log("PASS failed text sends preserve the draft; manual retry and WAV playback");

  // Keep the pointer stationary as the status notice moves the button.
  const hold = button("Hold to Talk");
  await hold.hover();
  await page.mouse.down();
  await page.getByText("Recording...", { exact: true }).waitFor();
  await page.evaluate(() => window.smoke.pulse());
  await page.waitForTimeout(1050);
  await page.mouse.up();
  await waitForPlayback(2);
  await tracksReleased();
  assert.ok(formats.has("audio/webm;codecs=opus"));
  console.log("PASS push-to-talk and release");

  await liveTurn();
  await waitForPlayback(3);
  assert.ok(formats.has("audio/pcm;rate=24000"));
  const session = page.locator(".meta span").nth(1);
  const oldSession = await session.innerText();
  await page.evaluate(() => window.smoke.gateway.close());
  await tracksReleased();
  await page.waitForFunction((old) => {
    const id = document.querySelector(".meta span:nth-child(2)")?.innerText;
    return document.querySelector(".status.connected") && id && id !== old && !id.includes("pending");
  }, oldSession);
  await liveTurn();
  await waitForPlayback(4);
  await button("Live on").click();
  await tracksReleased();
  const paths = await page.evaluate(() => [window.smoke.worklets, window.smoke.fallbacks]);
  assert.deepEqual(paths, [2, 0]);
  console.log("PASS Live Mode, AudioWorklet, reconnect and track cleanup");

  const silentStart = async () => {
    await page.evaluate(() => { window.smoke.silent = true; });
    await button("Live experimental").click();
    await page.getByText("calibrating 0%", { exact: true }).waitFor();
    await page.getByText(/No microphone signal/).waitFor();
    await tracksReleased();
    assert.equal(await page.locator(".vadPanel dd").first().innerText(), "off");
    await page.evaluate(() => { window.smoke.silent = false; });
  };
  await silentStart();
  await liveTurn("Retry microphone");
  await waitForPlayback(5);
  await button("Live on").click();
  await tracksReleased();
  await silentStart();
  await button("Use text").click();
  assert.equal(await page.getByRole("textbox").evaluate((el) => el === document.activeElement), true);
  await textTurn();
  await waitForPlayback(6);
  console.log("PASS silent input, capture release, microphone retry and text recovery");

  await page.evaluate(() => { window.smoke.deny = true; });
  await hold.click();
  await page.getByText(/Microphone permission was denied/).waitFor();
  await textTurn();
  await waitForPlayback(7);
  console.log("PASS simulated permission denial and text fallback");
  console.log("Firefox", browser.version(), "synthetic media only", [...formats]);
} finally {
  await browser.close();
}
