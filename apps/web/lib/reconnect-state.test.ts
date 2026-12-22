import { describe, expect, it } from "vitest";
import {
  INITIAL_RECONNECT_FEEDBACK,
  handleSessionStart,
  handleSocketClose,
  handleSocketOpen
} from "./reconnect-state";

describe("reconnect feedback state", () => {
  it("keeps initial connection silent until and after SESSION_START", () => {
    const opened = handleSocketOpen(INITIAL_RECONNECT_FEEDBACK, false);
    expect(opened.needsRecoveryAnnouncement).toBe(false);
    expect(opened.notice).toBeNull();
    expect(opened.error).toBeNull();

    const started = handleSessionStart(opened);
    expect(started.needsRecoveryAnnouncement).toBe(false);
    expect(started.notice).toBeNull();
    expect(started.error).toBeNull();
  });

  it("does not announce recovery when a reconnected socket opens before SESSION_START", () => {
    const closed = handleSocketClose();
    expect(closed.needsRecoveryAnnouncement).toBe(true);
    expect(closed.notice).toBeNull();
    expect(closed.error).toContain("Gateway disconnected");

    const opened = handleSocketOpen(closed, true);
    expect(opened.needsRecoveryAnnouncement).toBe(true);
    expect(opened.error).toBeNull();
    expect(opened.notice).toBe("Gateway connected. Waiting for a new session...");
    expect(opened.notice).not.toContain("new session has started");
  });

  it("announces recovery as a non-error notice only once SESSION_START arrives", () => {
    const closed = handleSocketClose();
    const opened = handleSocketOpen(closed, true);
    const started = handleSessionStart(opened);

    expect(started.needsRecoveryAnnouncement).toBe(false);
    expect(started.error).toBeNull();
    expect(started.notice).toBe("Gateway reconnected. A new session has started.");
  });

  it("handles disconnect again before SESSION_START without falsely announcing recovery", () => {
    const draft = "unsent draft message";
    const closed1 = handleSocketClose();
    const opened1 = handleSocketOpen(closed1, true);
    expect(opened1.notice).toBe("Gateway connected. Waiting for a new session...");

    // Disconnect again before SESSION_START arrives
    const closed2 = handleSocketClose();
    expect(closed2.needsRecoveryAnnouncement).toBe(true);
    expect(closed2.notice).toBeNull();
    expect(closed2.error).toContain("Gateway disconnected");
    expect(draft).toBe("unsent draft message");

    // Next reconnect succeeds with SESSION_START
    const opened2 = handleSocketOpen(closed2, true);
    expect(opened2.error).toBeNull();
    expect(opened2.notice).toBe("Gateway connected. Waiting for a new session...");

    const started = handleSessionStart(opened2);
    expect(started.error).toBeNull();
    expect(started.notice).toBe("Gateway reconnected. A new session has started.");
    expect(draft).toBe("unsent draft message");
  });
});
