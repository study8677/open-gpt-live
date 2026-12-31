import { expect, test, vi } from "vitest";
import { createPttSendQueue } from "./ptt-send-queue";

test("PTT sends blobs in capture order and waits for both before the final marker", async () => {
  const send = vi.fn(() => true);
  const recording = createPttSendQueue(send);
  let resolveFirst!: (chunk: string) => void;
  recording.enqueue(new Promise((resolve) => { resolveFirst = resolve; }));
  recording.enqueue(Promise.resolve("trailing"));
  const finished = recording.finish();

  const other = createPttSendQueue(send);
  other.enqueue(Promise.resolve("independent"));
  await other.finish();
  expect(send.mock.calls).toEqual([[0, "independent"], [1]]);

  resolveFirst("first");
  expect(await finished).toBe(true);
  expect(send.mock.calls.slice(2)).toEqual([[0, "first"], [1, "trailing"], [2]]);
});

test("a failed PTT send prevents subsequent chunks and the final marker", async () => {
  const send = vi.fn(() => { throw new Error("disconnected"); });
  const recording = createPttSendQueue(send);
  recording.enqueue(Promise.resolve("first"));
  recording.enqueue(Promise.resolve("trailing"));
  await expect(recording.finish()).rejects.toThrow("disconnected");
  expect(send).toHaveBeenCalledExactlyOnceWith(0, "first");
});

test("a cancelled PTT recording stops before its final marker", async () => {
  const send = vi.fn(() => false);
  const recording = createPttSendQueue(send);
  recording.enqueue(Promise.resolve("first"));
  recording.enqueue(Promise.resolve("trailing"));
  expect(await recording.finish()).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith(0, "first");
});
