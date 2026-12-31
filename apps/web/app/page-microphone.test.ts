import assert from "node:assert/strict";
import React, { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// Retain actual page handlers and elements while driving hook scheduling without a real connection.
const hooks = vi.hoisted(() => {
  type Effect = { deps: readonly unknown[]; cleanup?: (() => void) | void };
  let states: Array<{ value: unknown }> = [];
  let refs: Array<{ current: unknown }> = [];
  let effects: Effect[] = [];
  let pending: Array<() => void> = [];
  let stateIndex = 0, refIndex = 0, effectIndex = 0;

  return {
    render<T>(component: () => T): T {
      stateIndex = refIndex = effectIndex = 0;
      const result = component();
      for (const effect of pending.splice(0)) effect();
      return result;
    },
    reset() {
      for (const effect of effects) effect.cleanup?.();
      states = [];
      refs = [];
      effects = [];
      pending = [];
    },
    useState<T>(initial: T) {
      const slot = states[stateIndex++] ??= { value: initial };
      return [
        slot.value as T,
        (value: T | ((previous: T) => T)) => {
          slot.value = typeof value === "function"
            ? (value as (previous: T) => T)(slot.value as T)
            : value;
        }
      ] as const;
    },
    useRef<T>(initial: T) {
      return (refs[refIndex++] ??= { current: initial }) as { current: T };
    },
    useMemo<T>(calculate: () => T) { return calculate(); },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const index = effectIndex++;
      const previous = effects[index];
      if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
      const slot: Effect = { deps };
      effects[index] = slot;
      pending.push(() => {
        previous?.cleanup?.();
        slot.cleanup = effect();
      });
    }
  };
});

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useMemo: hooks.useMemo,
  useEffect: hooks.useEffect
}));

type Props = {
  children?: ReactNode;
  role?: string;
  "aria-label"?: string;
  disabled?: boolean;
  onKeyDown?: (event: object) => void;
  onKeyUp?: (event: object) => void;
  onClick?: () => void;
  onChange?: (event: object) => void;
  onSubmit?: (event: object) => void;
};
type Element = ReactElement<Props>;

function descendants(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!React.isValidElement<Props>(node)) return [];
  return [node, ...descendants(node.props.children)];
}

function button(tree: ReactNode, label: string) {
  const result = descendants(tree).find(
    node => node.type === "button" && node.props.children === label
  );
  assert.ok(result, `Missing button: ${label}`);
  return result.props;
}

function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement<Props>(node)) return textOf(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

function alerts(tree: ReactNode) {
  return descendants(tree).filter(node => node.props.role === "alert");
}

function flush() {
  return new Promise<void>(resolve => setImmediate(resolve));
}

let socket: FakeSocket;
class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = FakeSocket.CONNECTING;
  send = vi.fn<(frame: string) => void>();
  get sent(): Array<{ type: string; requestId?: string; text?: string; reason?: string }> {
    return this.send.mock.calls.map(([frame]) => JSON.parse(frame));
  }
  constructor() {
    super();
    socket = this;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  close() { this.readyState = 3; }
}

const audioNode = () => ({ connect() {}, disconnect() {} });
class FakeAudioContext {
  state = "running";
  destination = audioNode();
  audioWorklet = { async addModule() {} };
  createMediaStreamSource() { return audioNode(); }
  createGain() { return { ...audioNode(), gain: { value: 0 } }; }
  async close() {}
}
let worklet: FakeWorklet;
class FakeWorklet {
  constructor() { worklet = this; }
  port = { onmessage: null as ((event: MessageEvent) => void) | null, close() {} };
  connect() {}
  disconnect() {}
}

let Home: typeof import("./page").default;
let getUserMedia: () => Promise<unknown>;
let interval: (() => void) | undefined;
let now: number;

beforeEach(async () => {
  now = 100;
  interval = undefined;
  getUserMedia = async () => { throw new Error("No capture configured"); };
  vi.stubGlobal("React", React);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => getUserMedia() } });
  vi.stubGlobal("AudioWorkletNode", FakeWorklet);
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("window", {
    AudioContext: FakeAudioContext,
    setInterval: (callback: () => void) => { interval = callback; return 1; },
    clearInterval: () => { interval = undefined; },
    setTimeout: () => 1,
    clearTimeout: () => {}
  });
  vi.stubEnv("NEXT_PUBLIC_VAD_ADAPTIVE_ENABLED", "true");
  Home = (await import("./page")).default;
  hooks.render(Home);
  socket.open();
});

afterEach(() => {
  hooks.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("microphone error announcements", () => {
  for (const [label, failure, message] of [
    ["permission denial", new DOMException("Denied", "NotAllowedError"),
      "Microphone permission was denied. Text input is still available."],
    ["startup failure", new Error("Device not available"),
      "Could not start microphone recording. Text input is still available."]
  ] as const) {
    it(`announces ${label} once and keeps the text composer usable`, async () => {
      getUserMedia = async () => { throw failure; };
      const hold = button(hooks.render(Home), "Hold to Talk");
      assert.ok(hold.onKeyDown);
      hold.onKeyDown({ key: " ", preventDefault() {} });
      await flush();

      let tree = hooks.render(Home);
      assert.deepEqual(alerts(tree).map(textOf), [message]);
      const input = descendants(tree).find(node => node.props["aria-label"] === "Message");
      assert.ok(input?.props.onChange);
      input.props.onChange({ target: { value: "Text still works" } });
      assert.equal(button(hooks.render(Home), "Send").disabled, false);

      // Starting a fresh attempt clears the old feedback immediately.
      let rejectPending!: (reason: Error) => void;
      getUserMedia = () => new Promise((_, reject) => { rejectPending = reject; });
      button(hooks.render(Home), "Hold to Talk").onKeyDown?.({ key: " ", preventDefault() {} });
      tree = hooks.render(Home);
      assert.equal(alerts(tree).length, 0);
      assert.ok(!textOf(tree).includes(message));
      rejectPending(new Error("Device still unavailable"));
      await flush();
    });
  }

  it("keeps one no-signal alert with retry and text recovery, then clears it", async () => {
    let stopped = 0;
    getUserMedia = async () => ({ getTracks: () => [{ stop: () => stopped++ }] });
    button(hooks.render(Home), "Live experimental").onClick?.();
    await flush();
    hooks.render(Home);
    assert.ok(interval);
    now += 4_001;
    interval();
    const tree = hooks.render(Home);
    assert.equal(stopped, 1);
    const announcements = alerts(tree);
    assert.equal(announcements.length, 1);
    assert.match(textOf(announcements[0]), /No microphone signal/);
    assert.equal(button(announcements[0], "Retry microphone").disabled, false);
    button(announcements[0], "Use text").onClick?.();
    const cleared = hooks.render(Home);
    assert.equal(alerts(cleared).length, 0);
    assert.ok(!textOf(cleared).includes("No microphone signal"));
    assert.ok(descendants(cleared).some(node => node.props["aria-label"] === "Message"));
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("push-to-talk startup failure", () => {
  it("keeps a newer text request active and interruptible after a late permission denial", async () => {
    const pendingStream = deferred<unknown>();
    getUserMedia = () => pendingStream.promise;
    const hold = button(hooks.render(Home), "Hold to Talk");
    hold.onKeyDown?.({ key: " ", preventDefault() {} });
    hold.onKeyUp?.({ key: " ", preventDefault() {} });

    const pending = hooks.render(Home);
    assert.equal(button(pending, "Live experimental").disabled, true);
    const input = descendants(pending).find(node => node.props["aria-label"] === "Message");
    assert.ok(input?.props.onChange);
    input.props.onChange({ target: { value: "New text turn" } });
    const composer = hooks.render(Home);
    assert.equal(button(composer, "Send").disabled, false);
    const form = descendants(composer).find(node => node.type === "form");
    assert.ok(form?.props.onSubmit);
    form.props.onSubmit({ preventDefault() {} });

    const textRequest = socket.sent.find(message => message.type === "user.text");
    assert.ok(textRequest?.requestId);
    assert.equal(textRequest.text, "New text turn");
    assert.equal(button(hooks.render(Home), "Stop").disabled, false);

    pendingStream.reject(new DOMException("Denied", "NotAllowedError"));
    await flush();
    const tree = hooks.render(Home);
    assert.deepEqual(alerts(tree).map(textOf), [
      "Microphone permission was denied. Text input is still available."
    ]);
    assert.ok(!textOf(tree).includes("Requesting microphone permission"));
    assert.equal(button(tree, "Live experimental").disabled, false);
    // The active request's ID must survive the old attempt's cleanup.
    assert.equal(button(tree, "Stop").disabled, false);
    assert.equal(button(tree, "Hold to Talk").disabled, true);
    const nextInput = descendants(tree).find(node => node.props["aria-label"] === "Message");
    nextInput?.props.onChange?.({ target: { value: "Next draft" } });
    assert.equal(button(hooks.render(Home), "Send").disabled, true);

    button(hooks.render(Home), "Stop").onClick?.();
    assert.deepEqual(socket.sent.at(-1), {
      type: "interrupt", requestId: textRequest.requestId, reason: "user clicked stop"
    });
    assert.equal(button(hooks.render(Home), "Send").disabled, false);
  });

  it("cleans up a denied permission attempt when there is no newer turn", async () => {
    const pendingStream = deferred<unknown>();
    let calls = 0;
    getUserMedia = () => { calls++; return pendingStream.promise; };
    const hold = button(hooks.render(Home), "Hold to Talk");
    hold.onKeyDown?.({ key: " ", preventDefault() {} });
    hold.onKeyUp?.({ key: " ", preventDefault() {} });
    pendingStream.reject(new DOMException("Denied", "NotAllowedError"));
    await flush();

    let tree = hooks.render(Home);
    assert.deepEqual(alerts(tree).map(textOf), [
      "Microphone permission was denied. Text input is still available."
    ]);
    assert.ok(!textOf(tree).includes("Requesting microphone permission"));
    assert.equal(button(tree, "Stop").disabled, true);
    assert.equal(button(tree, "Hold to Talk").disabled, false);

    const retry = deferred<unknown>();
    getUserMedia = () => { calls++; return retry.promise; };
    button(tree, "Hold to Talk").onKeyDown?.({ key: " ", preventDefault() {} });
    assert.equal(calls, 2);
    tree = hooks.render(Home);
    assert.equal(alerts(tree).length, 0);
    retry.reject(new Error("Device unavailable"));
    await flush();
  });

  it("still releases the request and stream when MediaRecorder.start throws", async () => {
    class FailingRecorder extends EventTarget {
      static isTypeSupported() { return true; }
      state = "inactive";
      mimeType = "audio/webm";
      start() { throw new Error("Recording could not start"); }
    }

    let stopped = 0;
    vi.stubGlobal("MediaRecorder", FailingRecorder);
    getUserMedia = async () => ({ getTracks: () => [{ stop: () => stopped++ }] });
    button(hooks.render(Home), "Hold to Talk").onKeyDown?.({ key: " ", preventDefault() {} });
    await flush();

    const tree = hooks.render(Home);
    assert.deepEqual(alerts(tree).map(textOf), [
      "Could not start microphone recording. Text input is still available."
    ]);
    assert.equal(stopped, 1);
    assert.ok(!textOf(tree).includes("Recording..."));
    assert.equal(button(tree, "Stop").disabled, true);
    assert.equal(button(tree, "Hold to Talk").disabled, false);
  });
});

describe("push-to-talk recording ownership", () => {
  const space = { key: " ", preventDefault() {} };
  let recorder: TestRecorder;
  class TestRecorder extends EventTarget {
    static isTypeSupported() { return false; }
    mimeType = "";
    state = "inactive";
    start() {
      recorder = this;
      this.state = "recording";
    }
    data(bytes: Promise<ArrayBuffer>) {
      this.dispatchEvent(Object.assign(new Event("dataavailable"), {
        data: { size: 1, type: "audio/mp4", arrayBuffer: () => bytes }
      }));
    }
    stop() {
      this.state = "inactive";
      this.dispatchEvent(new Event("stop"));
    }
  }

  beforeEach(() => { vi.stubGlobal("MediaRecorder", TestRecorder); });

  async function hold() {
    const stop = vi.fn();
    getUserMedia = async () => ({ getTracks: () => [{ stop }] });
    button(hooks.render(Home), "Hold to Talk").onKeyDown?.(space);
    await flush();
    return stop;
  }

  it("releases capture at stop and sends the browser-selected format in capture order", async () => {
    const stop = await hold();
    const first = deferred<ArrayBuffer>();
    recorder.data(first.promise);
    recorder.data(Promise.resolve(Uint8Array.of(2).buffer));
    button(hooks.render(Home), "Release").onKeyUp?.(space);
    await flush();
    assert.equal(stop.mock.calls.length, 1);
    assert.equal(socket.sent.length, 0);
    first.resolve(Uint8Array.of(1).buffer);
    await flush();
    const requestId = socket.sent[0].requestId;
    const frame = { requestId, type: "audio.chunk", turnMode: "ptt", mimeType: "audio/mp4" };
    assert.deepEqual(socket.sent, [
      { ...frame, sequence: 0, chunk: "AQ==", isFinal: false },
      { ...frame, sequence: 1, chunk: "Ag==", isFinal: false },
      { ...frame, sequence: 2, isFinal: true }
    ]);
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "error", requestId, message: "transcription failed" })
    }));
    const tree = hooks.render(Home);
    assert.ok(!textOf(tree).includes("Transcribing..."));
    assert.equal(button(tree, "Stop").disabled, true);
  });

  it("a cancelled recording finishing late leaves the next recording alone", async () => {
    const first = deferred<ArrayBuffer>();
    const stop = await hold();
    recorder.data(first.promise);
    button(hooks.render(Home), "Release").onKeyUp?.(space);
    button(hooks.render(Home), "Stop").onClick?.();
    const nextStop = await hold();
    first.resolve(Uint8Array.of(1).buffer);
    await flush();
    assert.equal(button(hooks.render(Home), "Release").disabled, false);
    assert.equal(stop.mock.calls.length, 1);
    assert.equal(nextStop.mock.calls.length, 0);
    assert.deepEqual(socket.sent.map((frame) => frame.type), ["interrupt"]);
  });

  it.each(["encoding", "recorder"])("interrupts partial audio on %s failure", async (mode) => {
    const stop = await hold();
    recorder.data(Promise.resolve(Uint8Array.of(1).buffer));
    await flush();
    if (mode === "encoding") {
      recorder.data(Promise.reject(new Error("encoding failed")));
      button(hooks.render(Home), "Release").onKeyUp?.(space);
    } else {
      recorder.dispatchEvent(new Event("error"));
    }
    await flush();
    assert.deepEqual(socket.sent.map((frame) => frame.type), ["audio.chunk", "interrupt"]);
    assert.equal(socket.sent[1].requestId, socket.sent[0].requestId);
    assert.equal(stop.mock.calls.length, 1);
    assert.equal(button(hooks.render(Home), "Stop").disabled, true);
  });
});

describe("live mode startup guard", () => {
  it("does not start push-to-talk capture while live permission is pending", async () => {
    const permission = deferred<unknown>();
    const capture = vi.fn(() => permission.promise);
    getUserMedia = capture;
    const tree = hooks.render(Home);
    button(tree, "Live experimental").onClick?.();
    button(tree, "Hold to Talk").onKeyDown?.({ key: " ", preventDefault() {} });
    assert.equal(button(hooks.render(Home), "Hold to Talk").disabled, true);
    assert.equal(capture.mock.calls.length, 1);
    permission.resolve({ getTracks: () => [] });
    await flush();
  });

  it("cancels a live turn when the final marker succeeds but speech_end fails", async () => {
    getUserMedia = async () => ({ getTracks: () => [] });
    button(hooks.render(Home), "Live experimental").onClick?.();
    await flush();
    socket.send.mockImplementation((data) => {
      if (JSON.parse(data).type === "vad.speech_end") throw new Error("write failed");
    });
    for (const [frames, rms] of [[24, 0.001], [12, 0.2], [20, 0.001]]) {
      for (let i = 0; i < frames; i++) {
        now += 50;
        worklet.port.onmessage?.(new MessageEvent("message", {
          data: { rms, pcm: new ArrayBuffer(2400), sampleRate: 24000 }
        }));
      }
    }
    const start = socket.sent.find((frame) => frame.type === "vad.speech_start");
    assert.ok(start?.requestId);
    assert.deepEqual(socket.sent.slice(-3).map((frame) => frame.type),
      ["audio.chunk", "vad.speech_end", "interrupt"]);
    assert.equal(socket.sent.at(-1)?.requestId, start.requestId);
    const tree = hooks.render(Home);
    assert.equal(button(tree, "Stop").disabled, true);
    assert.ok(!textOf(tree).includes("Transcribing..."));
  });

  it("ignores rapid repeated activation while microphone permission is pending", async () => {
    let calls = 0;
    let stopped = 0;
    const pendingStream = deferred<{ getTracks: () => Array<{ stop: () => void }> }>();
    getUserMedia = () => {
      calls += 1;
      return pendingStream.promise;
    };

    const initialLiveBtn = button(hooks.render(Home), "Live experimental");
    initialLiveBtn.onClick?.();
    // Stale handler call before rerender must still be ignored by liveStartingRef.
    initialLiveBtn.onClick?.();
    // Rendered button should also reflect liveStarting while pending.
    const pendingTree = hooks.render(Home);
    const pendingLiveBtn = button(pendingTree, "Live experimental");
    assert.equal(pendingLiveBtn.disabled, true);
    pendingLiveBtn.onClick?.();
    assert.equal(calls, 1);

    pendingStream.resolve({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
    await flush();

    const activeTree = hooks.render(Home);
    assert.equal(button(activeTree, "Live on").disabled, false);
    assert.equal(stopped, 0);
  });

  it("allows retrying after a rejected permission request", async () => {
    let calls = 0;
    let stopped = 0;
    const first = deferred<{ getTracks: () => Array<{ stop: () => void }> }>();
    const second = deferred<{ getTracks: () => Array<{ stop: () => void }> }>();
    getUserMedia = () => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    };

    button(hooks.render(Home), "Live experimental").onClick?.();
    assert.equal(calls, 1);

    first.reject(new DOMException("Denied", "NotAllowedError"));
    await flush();

    const failedTree = hooks.render(Home);
    const failedAlerts = alerts(failedTree);
    assert.equal(failedAlerts.length, 1);
    assert.match(textOf(failedAlerts[0]), /Could not start live mode/);
    const retry = button(failedTree, "Live experimental");
    assert.equal(retry.disabled, false);

    retry.onClick?.();
    assert.equal(calls, 2);
    second.resolve({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
    await flush();

    const recoveredTree = hooks.render(Home);
    assert.equal(alerts(recoveredTree).length, 0);
    assert.equal(button(recoveredTree, "Live on").disabled, false);
    assert.equal(stopped, 0);
  });

  it("disposes a late stream if the socket disconnects while permission is pending", async () => {
    let calls = 0;
    let stopped = 0;
    const pendingStream = deferred<{ getTracks: () => Array<{ stop: () => void }> }>();
    getUserMedia = () => {
      calls += 1;
      return pendingStream.promise;
    };

    button(hooks.render(Home), "Live experimental").onClick?.();
    assert.equal(calls, 1);

    socket.close();
    socket.dispatchEvent(new Event("close"));
    hooks.render(Home);

    pendingStream.resolve({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
    await flush();

    const tree = hooks.render(Home);
    assert.equal(stopped, 1);
    assert.ok(descendants(tree).some(node => node.type === "button" && node.props.children === "Live experimental"));
  });
});

describe("cancelled text replies", () => {
  function send(text: string): string {
    const input = descendants(hooks.render(Home)).find(node => node.props["aria-label"] === "Message");
    assert.ok(input?.props.onChange);
    input.props.onChange({ target: { value: text } });
    const tree = hooks.render(Home);
    assert.equal(button(tree, "Send").disabled, false);
    const form = descendants(tree).find(node => node.type === "form");
    assert.ok(form?.props.onSubmit);
    form.props.onSubmit({ preventDefault() {} });
    const frame = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    assert.equal(frame.type, "user.text");
    assert.equal(frame.text, text);
    return frame.requestId;
  }

  function receive(message: object) {
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  function transcript() {
    return descendants(hooks.render(Home))
      .filter(node => node.type === "article")
      .map(node => textOf(node));
  }

  for (const ending of ["error", "disconnect", "interrupt", "llm.done", "tts.end"] as const) {
    it(`removes only the pending reply after ${ending} and ignores late events`, () => {
      // A settled, silent turn belongs to a different request.
      const earlier = send("Earlier");
      receive({ type: "tts.end", requestId: earlier, reason: "stop" });
      const previous = transcript();

      const first = send("First");
      receive({ type: "llm.delta", requestId: first, delta: "Partial" });
      button(hooks.render(Home), "Stop").onClick?.();
      const requestId = send("Second");
      const history = [...previous, "YouFirst", "AssistantPartial", "YouSecond"];
      assert.deepEqual(transcript(), [...history, "Assistant..."]);

      // An old cancellation must not clear the new placeholder.
      receive({ type: "error", requestId: first, message: "Old request" });
      assert.deepEqual(transcript(), [...history, "Assistant..."]);
      if (ending === "disconnect") {
        socket.close();
        socket.dispatchEvent(new Event("close"));
      } else if (ending === "interrupt") {
        button(hooks.render(Home), "Stop").onClick?.();
      } else if (ending === "error") {
        receive({ type: "error", requestId, message: "Request failed" });
      } else {
        receive({ type: ending, requestId, reason: "interrupted" });
      }
      receive({ type: "llm.delta", requestId, delta: "Too late" });
      assert.deepEqual(transcript(), history);
    });
  }
});
