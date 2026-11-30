interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

const STORAGE_PREFIX = "p1_api_cache_v1:";
const MAX_STORAGE_BYTES = 1_500_000;

const memoryCache = new Map<string, CacheEntry<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();

function getStorageKey(key: string): string {
  return `${STORAGE_PREFIX}${key}`;
}

function evictOldestStorageEntries(): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    const entries: Array<{ key: string; timestamp: number }> = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const storageKey = window.sessionStorage.key(i);
      if (!storageKey || !storageKey.startsWith(STORAGE_PREFIX)) continue;
      let ts = 0;
      try {
        const raw = window.sessionStorage.getItem(storageKey);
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
      window.sessionStorage.removeItem(entries[i].key);
    }
  } catch {
    // Ignore sessionStorage errors
  }
}

export function getCachedJson<T>(key: string, ttlMs: number): T | null {
  const now = Date.now();
  const mem = memoryCache.get(key);
  if (mem) {
    if (now - mem.timestamp < ttlMs) {
      return mem.data as T;
    }
    memoryCache.delete(key);
  }

  if (typeof window !== "undefined" && window.sessionStorage) {
    const storageKey = getStorageKey(key);
    try {
      const raw = window.sessionStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as CacheEntry<T>;
        if (
          parsed &&
          typeof parsed.timestamp === "number" &&
          now - parsed.timestamp < ttlMs &&
          parsed.data !== undefined
        ) {
          memoryCache.set(key, parsed);
          return parsed.data;
        }
        window.sessionStorage.removeItem(storageKey);
      }
    } catch {
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {
        // Ignore
      }
    }
  }

  return null;
}

export function setCachedJson<T>(key: string, data: T): void {
  const entry: CacheEntry<T> = {
    data,
    timestamp: Date.now(),
  };
  memoryCache.set(key, entry);

  if (typeof window !== "undefined" && window.sessionStorage) {
    const storageKey = getStorageKey(key);
    try {
      const serialized = JSON.stringify(entry);
      if (serialized.length > MAX_STORAGE_BYTES) {
        return;
      }
      try {
        window.sessionStorage.setItem(storageKey, serialized);
      } catch {
        evictOldestStorageEntries();
        try {
          window.sessionStorage.setItem(storageKey, serialized);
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
  if (!keyPrefix) {
    memoryCache.clear();
    if (typeof window !== "undefined" && window.sessionStorage) {
      try {
        const keys: string[] = [];
        for (let i = 0; i < window.sessionStorage.length; i++) {
          const k = window.sessionStorage.key(i);
          if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k);
        }
        for (const k of keys) window.sessionStorage.removeItem(k);
      } catch {
        // Ignore
      }
    }
    return;
  }

  for (const k of Array.from(memoryCache.keys())) {
    if (k.startsWith(keyPrefix)) memoryCache.delete(k);
  }
  if (typeof window !== "undefined" && window.sessionStorage) {
    try {
      const fullPrefix = getStorageKey(keyPrefix);
      const keys: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith(fullPrefix)) keys.push(k);
      }
      for (const k of keys) window.sessionStorage.removeItem(k);
    } catch {
      // Ignore
    }
  }
}

export async function fetchJsonCached<T>(
  cacheKey: string,
  url: string,
  ttlMs = 900_000,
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
