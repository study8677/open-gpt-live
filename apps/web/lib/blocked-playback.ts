interface RetryablePlayback {
  requestId: string;
  audio: Pick<HTMLAudioElement, "play">;
}

export async function startPlayback<T extends RetryablePlayback>(
  playback: T,
  currentAudioRef: { current: T["audio"] | null },
  blockedRef: { current: T | null },
  setManualPlaybackRequestId: (requestId: string | null) => void
): Promise<void> {
  try {
    await playback.audio.play();
  } catch {
    // Cleanup or newer audio may have replaced this object while play() was pending.
    if (currentAudioRef.current === playback.audio) {
      blockedRef.current = playback;
      setManualPlaybackRequestId(playback.requestId);
    }
  }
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
