export interface ReconnectFeedbackState {
  needsRecoveryAnnouncement: boolean;
  notice: string | null;
  error: string | null;
}

export const INITIAL_RECONNECT_FEEDBACK: ReconnectFeedbackState = {
  needsRecoveryAnnouncement: false,
  notice: null,
  error: null
};

export function handleSocketOpen(
  state: ReconnectFeedbackState,
  restoredConnection: boolean
): ReconnectFeedbackState {
  const needsRecoveryAnnouncement =
    state.needsRecoveryAnnouncement || restoredConnection;
  return {
    needsRecoveryAnnouncement,
    notice: needsRecoveryAnnouncement
      ? "Gateway connected. Waiting for a new session..."
      : null,
    error: null
  };
}

export function handleSocketClose(): ReconnectFeedbackState {
  return {
    needsRecoveryAnnouncement: true,
    notice: null,
    error:
      "Gateway disconnected. Reconnecting automatically; the next connection starts a new session."
  };
}

export function handleSessionStart(
  state: ReconnectFeedbackState
): ReconnectFeedbackState {
  if (state.needsRecoveryAnnouncement) {
    return {
      needsRecoveryAnnouncement: false,
      notice: "Gateway reconnected. A new session has started.",
      error: null
    };
  }
  return {
    needsRecoveryAnnouncement: false,
    notice: null,
    error: null
  };
}
