import {
  SYNC_CYCLE_MS,
  SYNC_CYCLE_TRIGGER_EVENT,
  advanceSyncCycle,
  getSyncCycleState,
} from "./clientCache";

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
let sharedLastActivityAt = Date.now();
let sharedSchedulerRefs = 0;
let sharedSchedulerTimer: ReturnType<typeof setInterval> | null = null;
let sharedListenersBound = false;

function isSharedVisibleAndActive(idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS): boolean {
  if (typeof document !== "undefined" && document.hidden) return false;
  if (Date.now() - sharedLastActivityAt > idleTimeoutMs) return false;
  return true;
}

function checkAndAdvanceGlobalCycle(): void {
  if (!isSharedVisibleAndActive()) return;
  const { isSlotDue } = getSyncCycleState();
  if (isSlotDue) {
    advanceSyncCycle(true);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent(SYNC_CYCLE_TRIGGER_EVENT, { detail: { forceRefresh: false } })
      );
    }
  }
}

function handleSharedActivity(): void {
  sharedLastActivityAt = Date.now();
  checkAndAdvanceGlobalCycle();
}

export function retainGlobalSyncScheduler(): () => void {
  sharedSchedulerRefs++;
  if (typeof window !== "undefined" && !sharedListenersBound) {
    sharedListenersBound = true;
    document.addEventListener("visibilitychange", handleSharedActivity);
    window.addEventListener("pointerdown", handleSharedActivity, { passive: true });
    window.addEventListener("keydown", handleSharedActivity, { passive: true });
    window.addEventListener("focus", handleSharedActivity, { passive: true });
  }
  if (!sharedSchedulerTimer) {
    sharedSchedulerTimer = setInterval(checkAndAdvanceGlobalCycle, 5_000);
  }
  return () => {
    sharedSchedulerRefs = Math.max(0, sharedSchedulerRefs - 1);
    if (sharedSchedulerRefs === 0) {
      if (sharedSchedulerTimer) {
        clearInterval(sharedSchedulerTimer);
        sharedSchedulerTimer = null;
      }
      if (typeof window !== "undefined" && sharedListenersBound) {
        sharedListenersBound = false;
        document.removeEventListener("visibilitychange", handleSharedActivity);
        window.removeEventListener("pointerdown", handleSharedActivity);
        window.removeEventListener("keydown", handleSharedActivity);
        window.removeEventListener("focus", handleSharedActivity);
      }
    }
  };
}

/**
 * Visibility- & idle-aware polling helper that avoids firing background API
 * requests while the browser tab is hidden/minimized or inactive for long
 * periods. Standard dashboard sync subscribers synchronize to the shared
 * fixed wall-clock schedule (:05, :15, :25, :35, :45, :55).
 */
export function createVisibilityAwareInterval(
  callback: (forceRefresh?: boolean) => void,
  intervalMs: number,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
): () => void {
  if ((intervalMs === SYNC_CYCLE_MS || intervalMs === 900_000) && typeof window !== "undefined") {
    const releaseScheduler = retainGlobalSyncScheduler();
    let pendingTrigger = false;
    let pendingForce = false;

    const onTrigger = (ev: Event) => {
      const detail = (ev as CustomEvent<{ forceRefresh?: boolean }>).detail;
      const force = Boolean(detail?.forceRefresh);
      if (typeof document !== "undefined" && document.hidden) {
        pendingTrigger = true;
        pendingForce = pendingForce || force;
        return;
      }
      pendingTrigger = false;
      pendingForce = false;
      callback(force);
    };

    const onResume = () => {
      if (pendingTrigger && typeof document !== "undefined" && !document.hidden) {
        const force = pendingForce;
        pendingTrigger = false;
        pendingForce = false;
        callback(force);
      }
    };

    window.addEventListener(SYNC_CYCLE_TRIGGER_EVENT, onTrigger);
    document.addEventListener("visibilitychange", onResume);

    return () => {
      window.removeEventListener(SYNC_CYCLE_TRIGGER_EVENT, onTrigger);
      document.removeEventListener("visibilitychange", onResume);
      releaseScheduler();
    };
  }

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
    callback(false);
  };

  const timer = setInterval(runIfVisible, intervalMs);

  const handleVisibilityChange = () => {
    if (typeof document !== "undefined" && !document.hidden) {
      lastActivityAt = Date.now();
      pausedForIdle = false;
      if (Date.now() - lastRunAt >= intervalMs) {
        lastRunAt = Date.now();
        callback(false);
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
          callback(false);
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
