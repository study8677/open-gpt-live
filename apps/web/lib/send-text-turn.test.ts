import { afterEach, describe, expect, it, vi } from "vitest";
import { WS_EVENTS } from "@open-gpt-live/protocol";
import { sendTextTurn } from "./send-text-turn";

afterEach(() => vi.unstubAllGlobals());

describe("text turns", () => {
  it.each([
    { state: "closing socket", readyState: 2, throws: false, attempted: false },
    { state: "throwing socket", readyState: 1, throws: true, attempted: true }
  ])("retains the draft for a $state and commits only a manual retry", ({
    readyState, throws, attempted
  }) => {
    vi.stubGlobal("WebSocket", { OPEN: 1 });
    const draft = "  An unsent example draft.  ";
    const composer = { draft, messages: [] as Array<{ role: string; content: string }> };
    const text = draft.trim();
    const commit = vi.fn(() => {
      composer.draft = "";
      composer.messages.push({ role: "user", content: text }, { role: "assistant", content: "" });
    });
    const failedSend = vi.fn(() => {
      if (throws) throw new Error("synthetic disconnect");
    });

    expect(sendTextTurn({ readyState, send: failedSend }, "failed", text, commit)).toBe(false);
    expect(failedSend).toHaveBeenCalledTimes(attempted ? 1 : 0);
    expect(commit).not.toHaveBeenCalled();
    expect(composer).toEqual({ draft, messages: [] });

    const retry = vi.fn(() => expect(commit).not.toHaveBeenCalled());
    expect(sendTextTurn({ readyState: 1, send: retry }, "retry", text, commit)).toBe(true);
    expect(retry).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: WS_EVENTS.USER_TEXT, requestId: "retry", text })
    );
    expect(commit).toHaveBeenCalledOnce();
    expect(composer).toEqual({
      draft: "",
      messages: [{ role: "user", content: text }, { role: "assistant", content: "" }]
    });
  });
});
