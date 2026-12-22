import { describe, expect, it, vi } from "vitest";
import { retryBlockedPlayback } from "./blocked-playback";

function deferredPlayback() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const pending = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { audio: { play: vi.fn(() => pending) }, resolve, reject };
}

describe("manual playback retry", () => {
  it("does not restore a cancelled retry", async () => {
    const playback = deferredPlayback();
    const ref = { current: { requestId: "old", audio: playback.audio } as
      { requestId: string; audio: typeof playback.audio } | null };
    const setManual = vi.fn();
    const retry = retryBlockedPlayback(ref, setManual);

    ref.current = null;
    setManual(null);
    playback.reject(new Error("cancelled"));
    await retry;

    expect(ref.current).toBeNull();
    expect(setManual.mock.calls).toEqual([[null], [null]]);
  });

  it.each(["resolve", "reject"] as const)(
    "does not overwrite a new blocked playback when the old attempt %ss",
    async (outcome) => {
      const playback = deferredPlayback();
      const newer = deferredPlayback();
      // Reuse the request ID to ensure different chunks cannot be confused.
      const old = { requestId: "same-request", audio: playback.audio };
      const next = { requestId: "same-request", audio: newer.audio };
      const ref = { current: old as typeof old | null };
      const setManual = vi.fn();
      const retry = retryBlockedPlayback(ref, setManual);

      ref.current = next;
      setManual(next.requestId);
      if (outcome === "resolve") playback.resolve();
      else playback.reject(new Error("old playback failed"));
      await retry;

      expect(ref.current).toBe(next);
      expect(setManual.mock.calls).toEqual([[null], [next.requestId]]);
    }
  );

  it("keeps the current failed request available and clears it on success", async () => {
    const audio = { play: vi.fn()
      .mockRejectedValueOnce(new Error("still blocked"))
      .mockResolvedValueOnce(undefined) };
    const blocked = { requestId: "current", audio };
    const ref = { current: blocked as typeof blocked | null };
    const setManual = vi.fn();

    await retryBlockedPlayback(ref, setManual);
    expect(ref.current).toBe(blocked);
    expect(setManual.mock.calls).toEqual([[null], ["current"]]);

    await retryBlockedPlayback(ref, setManual);
    expect(ref.current).toBeNull();
    expect(setManual.mock.calls).toEqual([[null], ["current"], [null]]);
  });
});
