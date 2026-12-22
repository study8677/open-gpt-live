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
  onClick?: () => void;
  onChange?: (event: object) => void;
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
class FakeWorklet {
  port = { onmessage: null, close() {} };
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
    clearInterval: () => { interval = undefined; }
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
