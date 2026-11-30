export const SYNC_CYCLE_MS = 15 * 60 * 1000;
export const SYNC_CYCLE_UPDATED_EVENT = "p1:sync-cycle-updated";
export const SYNC_CYCLE_TRIGGER_EVENT = "p1:sync-cycle-trigger";

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

interface SyncCycleAnchor {
  lastProcessedSlotMs: number;
  cacheValidSinceMs: number;
  lastSyncAtMs: number;
}

const STORAGE_PREFIX = "p1_api_cache_v3:";
const LEGACY_STORAGE_PREFIXES = ["p1_api_cache_v1:", "p1_api_cache_v2:"];
const SYNC_ANCHOR_KEY = "p1_sync_cycle_anchor_v4";
const LEGACY_SYNC_ANCHOR_KEYS = [
  "p1_sync_cycle_anchor_v1",
  "p1_sync_cycle_anchor_v2",
  "p1_sync_cycle_anchor_v3",
];
const MAX_STORAGE_BYTES = 1_500_000;

const memoryCache = new Map<string, CacheEntry<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();
let memorySyncAnchor: SyncCycleAnchor | null = null;
let legacyCleaned = false;

function getPersistentStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    if (window.localStorage) {
      if (!legacyCleaned) {
        legacyCleaned = true;
        cleanupLegacyStorage();
      }
      return window.localStorage;
    }
  } catch {
    // Fallback to sessionStorage if localStorage is blocked
  }
  try {
    return window.sessionStorage || null;
  } catch {
    return null;
  }
}

function cleanupLegacyStorage(): void {
  if (typeof window === "undefined") return;
  for (const store of [window.sessionStorage, window.localStorage]) {
    if (!store) continue;
    try {
      for (const k of LEGACY_SYNC_ANCHOR_KEYS) {
        store.removeItem(k);
      }
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && LEGACY_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        store.removeItem(k);
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Computes fixed wall-clock 15-minute slots (:00, :15, :30, :45 of every hour).
 * Example: 21:09 -> cycleStartMs = 21:00:00, nextSyncAtMs = 21:15:00.
 */
export function getWallClockSyncWindow(now = Date.now()): {
  cycleStartMs: number;
  nextSyncAtMs: number;
  remainingMs: number;
} {
  const d = new Date(now);
  const slotMinute = Math.floor(d.getMinutes() / 15) * 15;
  const cycleStartMs = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    slotMinute,
    0,
    0
  ).getTime();
  const nextSyncAtMs = cycleStartMs + SYNC_CYCLE_MS;
  const remainingMs = Math.max(0, nextSyncAtMs - now);
  return { cycleStartMs, nextSyncAtMs, remainingMs };
}

export function formatSyncSlotHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function getLockedSyncSlotHHMM(now = Date.now()): string {
  return formatSyncSlotHHMM(getWallClockSyncWindow(now).cycleStartMs);
}

function readRawStoredAnchor(store: Storage | null, now = Date.now()): SyncCycleAnchor | null {
  if (!store) return null;
  try {
    const raw = store.getItem(SYNC_ANCHOR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncCycleAnchor>;
    if (
      typeof parsed.lastProcessedSlotMs === "number" &&
      typeof parsed.cacheValidSinceMs === "number"
    ) {
      const { cycleStartMs } = getWallClockSyncWindow(now);
      return {
        lastProcessedSlotMs: parsed.lastProcessedSlotMs,
        cacheValidSinceMs: parsed.cacheValidSinceMs,
        lastSyncAtMs: cycleStartMs,
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function writeSyncAnchor(anchor: SyncCycleAnchor): void {
  memorySyncAnchor = anchor;
  const store = getPersistentStorage();
  if (store) {
    try {
      store.setItem(SYNC_ANCHOR_KEY, JSON.stringify(anchor));
    } catch {
      // Ignore storage write errors
    }
  }
}

function readSyncAnchor(now = Date.now()): SyncCycleAnchor | null {
  if (memorySyncAnchor) return memorySyncAnchor;
  const store = getPersistentStorage();
  const parsed = readRawStoredAnchor(store, now);
  if (!parsed) return null;

  // On initial page load / browser refresh, align lastProcessedSlotMs to the
  // active :00/:15/:30/:45 slot so mount/focus never triggers an extra
  // sync mid-slot (existing cached data in localStorage for this slot is kept).
  const { cycleStartMs } = getWallClockSyncWindow(now);
  const aligned: SyncCycleAnchor = {
    lastProcessedSlotMs: Math.max(parsed.lastProcessedSlotMs, cycleStartMs),
    cacheValidSinceMs: Math.max(parsed.cacheValidSinceMs, cycleStartMs),
    lastSyncAtMs: cycleStartMs,
  };
  writeSyncAnchor(aligned);
  return aligned;
}

function ensureSyncAnchor(now = Date.now()): SyncCycleAnchor {
  const existing = readSyncAnchor(now);
  if (existing) return existing;
  const { cycleStartMs } = getWallClockSyncWindow(now);
  const fresh: SyncCycleAnchor = {
    lastProcessedSlotMs: cycleStartMs,
    cacheValidSinceMs: cycleStartMs,
    lastSyncAtMs: cycleStartMs,
  };
  writeSyncAnchor(fresh);
  return fresh;
}

function dispatchSyncUpdated(anchor: SyncCycleAnchor): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(SYNC_CYCLE_UPDATED_EVENT, { detail: anchor })
    );
  }
}

export function getSyncCycleState(now = Date.now()): {
  cycleStartMs: number;
  cacheValidSinceMs: number;
  lastProcessedSlotMs: number;
  lastSyncAtMs: number;
  nextSyncAtMs: number;
  remainingMs: number;
  isSlotDue: boolean;
} {
  const anchor = ensureSyncAnchor(now);
  const { cycleStartMs, nextSyncAtMs, remainingMs } = getWallClockSyncWindow(now);
  const cacheValidSinceMs = Math.max(cycleStartMs, anchor.cacheValidSinceMs);
  return {
    cycleStartMs,
    cacheValidSinceMs,
    lastProcessedSlotMs: anchor.lastProcessedSlotMs,
    // Always lock lastSyncAtMs strictly to the :00/:15/:30/:45 slot
    lastSyncAtMs: cycleStartMs,
    nextSyncAtMs,
    remainingMs,
    isSlotDue: cycleStartMs > anchor.lastProcessedSlotMs,
  };
}

export function advanceSyncCycle(clearCaches = true, now = Date.now(), manualForce = false): SyncCycleAnchor {
  const { cycleStartMs } = getWallClockSyncWindow(now);
  const store = getPersistentStorage();
  const storedAnchor = readRawStoredAnchor(store, now);

  // If another open tab already rolled over to the current :x5 slot and is
  // populating localStorage, do not wipe its fresh cache.
  if (!manualForce && storedAnchor && storedAnchor.lastProcessedSlotMs >= cycleStartMs) {
    const adopted: SyncCycleAnchor = {
      lastProcessedSlotMs: storedAnchor.lastProcessedSlotMs,
      cacheValidSinceMs: Math.max(cycleStartMs, storedAnchor.cacheValidSinceMs),
      lastSyncAtMs: cycleStartMs,
    };
    memorySyncAnchor = adopted;
    dispatchSyncUpdated(adopted);
    return adopted;
  }

  if (clearCaches) {
    if (manualForce) {
      clearCachedJson();
    } else {
      clearStaleCachedJsonBefore(cycleStartMs);
    }
  }

  const next: SyncCycleAnchor = {
    lastProcessedSlotMs: cycleStartMs,
    cacheValidSinceMs: manualForce ? Math.max(cycleStartMs, now) : cycleStartMs,
    lastSyncAtMs: cycleStartMs,
  };
  writeSyncAnchor(next);
  dispatchSyncUpdated(next);
  return next;
}

export function touchSyncTimestamp(now = Date.now()): SyncCycleAnchor {
  const existing = readSyncAnchor(now);
  const { cycleStartMs } = getWallClockSyncWindow(now);
  const next: SyncCycleAnchor = existing
    ? {
        lastProcessedSlotMs: Math.max(existing.lastProcessedSlotMs, cycleStartMs),
        cacheValidSinceMs: Math.max(existing.cacheValidSinceMs, cycleStartMs),
        lastSyncAtMs: cycleStartMs,
      }
    : {
        lastProcessedSlotMs: cycleStartMs,
        cacheValidSinceMs: cycleStartMs,
        lastSyncAtMs: cycleStartMs,
      };
  writeSyncAnchor(next);
  dispatchSyncUpdated(next);
  return next;
}

export function triggerGlobalSyncNow(): void {
  advanceSyncCycle(true, Date.now(), true);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(SYNC_CYCLE_TRIGGER_EVENT, { detail: { forceRefresh: true } })
    );
  }
}

function getStorageKey(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

function evictOldestStorageEntries(store: Storage): void {
  try {
    const entries: Array<{ key: string; timestamp: number }> = [];
    for (let i = 0; i < store.length; i++) {
      const storageKey = store.key(i);
      if (!storageKey || !storageKey.startsWith(STORAGE_PREFIX)) continue;
      let ts = 0;
      try {
        const raw = store.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<CacheEntry<unknown>>;
          if (typeof parsed.timestamp === "number") ts = parsed.timestamp;
        }
      } catch {
        ts = 0;
      }
      entries.push({ key: storageKey, timestamp: ts });
    }
    entries.sort((a, b) => a.timestamp - b.timestamp);
    const removeCount = Math.max(1, Math.ceil(entries.length / 2));
    for (let i = 0; i < removeCount && i < entries.length; i++) {
      store.removeItem(entries[i].key);
    }
  } catch {
    // Ignore storage eviction errors
  }
}

function clearStaleCachedJsonBefore(minTimestampMs: number): void {
  for (const [k, entry] of Array.from(memoryCache.entries())) {
    if (entry.timestamp < minTimestampMs) memoryCache.delete(k);
  }
  const store = getPersistentStorage();
  if (store) {
    try {
      const keysToDelete: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (!k || !k.startsWith(STORAGE_PREFIX)) continue;
        try {
          const raw = store.getItem(k);
          if (!raw) {
            keysToDelete.push(k);
            continue;
          }
          const parsed = JSON.parse(raw) as Partial<CacheEntry<unknown>>;
          if (typeof parsed.timestamp !== "number" || parsed.timestamp < minTimestampMs) {
            keysToDelete.push(k);
          }
        } catch {
          keysToDelete.push(k);
        }
      }
      for (const k of keysToDelete) store.removeItem(k);
    } catch {
      // Ignore
    }
  }
}

export function getCachedJson<T>(key: string, ttlMs: number): T | null {
  const now = Date.now();
  const { cacheValidSinceMs } = getSyncCycleState(now);
  const isEntryFresh = (ts: number) => {
    if (now - ts >= ttlMs) return false;
    if (ttlMs >= SYNC_CYCLE_MS && ts < cacheValidSinceMs) return false;
    return true;
  };

  const mem = memoryCache.get(key);
  if (mem) {
    if (isEntryFresh(mem.timestamp)) {
      return mem.data as T;
    }
    memoryCache.delete(key);
  }

  const store = getPersistentStorage();
  if (store) {
    const storageKey = getStorageKey(key);
    try {
      const raw = store.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CacheEntry<T>;
        if (
          parsed &&
          typeof parsed.timestamp === "number" &&
          isEntryFresh(parsed.timestamp) &&
          parsed.data !== undefined
        ) {
          memoryCache.set(key, parsed);
          return parsed.data;
        }
        store.removeItem(storageKey);
      }
    } catch {
      try {
        store.removeItem(storageKey);
      } catch {
        // Ignore
      }
    }
  }

  return null;
}

export function setCachedJson<T>(key: string, data: T): void {
  const now = Date.now();
  const entry: CacheEntry<T> = {
    data,
    timestamp: now,
  };
  memoryCache.set(key, entry);
  touchSyncTimestamp(now);

  const store = getPersistentStorage();
  if (store) {
    const storageKey = getStorageKey(key);
    try {
      const serialized = JSON.stringify(entry);
      if (serialized.length > MAX_STORAGE_BYTES) {
        return;
      }
      try {
        store.setItem(storageKey, serialized);
      } catch {
        evictOldestStorageEntries(store);
        try {
          store.setItem(storageKey, serialized);
        } catch {
          // Ignore if quota is still exceeded
        }
      }
    } catch {
      // Ignore serialization errors
    }
  }
}

export function clearCachedJson(keyPrefix?: string): void {
  const store = getPersistentStorage();
  if (!keyPrefix) {
    memoryCache.clear();
    if (store) {
      try {
        const keys: string[] = [];
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k);
        }
        for (const k of keys) store.removeItem(k);
      } catch {
        // Ignore
      }
    }
    return;
  }

  for (const k of Array.from(memoryCache.keys())) {
    if (k.startsWith(keyPrefix)) memoryCache.delete(k);
  }
  if (store) {
    try {
      const fullPrefix = getStorageKey(keyPrefix);
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k && k.startsWith(fullPrefix)) keys.push(k);
      }
      for (const k of keys) store.removeItem(k);
    } catch {
      // Ignore
    }
  }
}

export async function fetchJsonCached<T>(
  cacheKey: string,
  url: string,
  ttlMs = SYNC_CYCLE_MS,
  forceRefresh = false,
  fetchInit?: RequestInit
): Promise<T> {
  if (!forceRefresh) {
    const cached = getCachedJson<T>(cacheKey, ttlMs);
    if (cached !== null) {
      return cached;
    }

    const existing = inFlightRequests.get(cacheKey);
    if (existing) {
      return existing as Promise<T>;
    }
  }

  const requestPromise = (async (): Promise<T> => {
    const res = await fetch(url, {
      ...fetchInit,
      cache: forceRefresh ? "no-store" : fetchInit?.cache,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response (${res.status}) from ${url}`);
    }
    if (!res.ok) {
      const errObj = json as { error?: string; message?: string };
      throw new Error(errObj?.error || errObj?.message || `HTTP ${res.status}`);
    }
    setCachedJson(cacheKey, json as T);
    return json as T;
  })();

  inFlightRequests.set(cacheKey, requestPromise);
  try {
    return await requestPromise;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}
