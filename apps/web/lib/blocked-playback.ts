interface RetryablePlayback {
  requestId: string;
  audio: Pick<HTMLAudioElement, "play">;
}

export async function retryBlockedPlayback<T extends RetryablePlayback>(
  blockedRef: { current: T | null },
  setManualPlaybackRequestId: (requestId: string | null) => void
): Promise<void> {
  const blocked = blockedRef.current;
  if (!blocked) {
    return;
  }

  try {
    setManualPlaybackRequestId(null);
    await blocked.audio.play();
    // Cancellation or a later blocked chunk may have replaced this object.
    if (blockedRef.current === blocked) {
      blockedRef.current = null;
    }
  } catch {
    if (blockedRef.current === blocked) {
      setManualPlaybackRequestId(blocked.requestId);
    }
  }
}
