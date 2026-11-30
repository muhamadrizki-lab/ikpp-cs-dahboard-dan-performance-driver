/**
 * Visibility- & idle-aware polling helper that avoids firing background API
 * requests while the browser tab is hidden/minimized or inactive for long
 * periods, and refreshes once upon return if the interval has elapsed.
 */
export function createVisibilityAwareInterval(
  callback: () => void,
  intervalMs: number,
  idleTimeoutMs = 20 * 60 * 1000
): () => void {
  let lastRunAt = Date.now();
  let lastActivityAt = Date.now();
  let pausedForIdle = false;

  const isVisibleAndActive = () => {
    if (typeof document !== "undefined" && document.hidden) return false;
    if (Date.now() - lastActivityAt > idleTimeoutMs) {
      pausedForIdle = true;
      return false;
    }
    return true;
  };

  const runIfVisible = () => {
    if (!isVisibleAndActive()) {
      return;
    }
    lastRunAt = Date.now();
    callback();
  };

  const timer = setInterval(runIfVisible, intervalMs);

  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && !document.hidden) {
      lastActivityAt = Date.now();
      pausedForIdle = false;
      if (Date.now() - lastRunAt >= intervalMs) {
        lastRunAt = Date.now();
        callback();
      }
    }
  };

  const handleActivity = () => {
    const now = Date.now();
    const wasIdle = pausedForIdle || now - lastActivityAt > idleTimeoutMs;
    lastActivityAt = now;
    if (wasIdle) {
      pausedForIdle = false;
      if (typeof document === "undefined" || !document.hidden) {
        if (now - lastRunAt >= intervalMs) {
          lastRunAt = now;
          callback();
        }
      }
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", handleActivity, { passive: true });
    window.addEventListener("keydown", handleActivity, { passive: true });
    window.addEventListener("focus", handleActivity, { passive: true });
  }

  return () => {
    clearInterval(timer);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerdown", handleActivity);
      window.removeEventListener("keydown", handleActivity);
      window.removeEventListener("focus", handleActivity);
    }
  };
}
