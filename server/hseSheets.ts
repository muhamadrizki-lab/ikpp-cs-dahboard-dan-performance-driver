import fs from "fs";

export interface HttpResult {
  statusCode: number;
  payload: any;
}

export function setNoCacheHeaders(res: any) {
  if (typeof res?.setHeader === "function") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }
}

export const SERVER_CACHE_MAX_TTL_MS = 10 * 60 * 1000;

export function getWallClockSlotStartMsUtc(now = Date.now()): number {
  const d = new Date(now);
  const slotMinute = Math.floor((d.getUTCMinutes() - 5) / 10) * 10 + 5;
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    d.getUTCHours(),
    slotMinute,
    0,
    0
  );
}

export function isServerCacheFresh(
  timestampMs: number,
  now = Date.now(),
  ttlMs = SERVER_CACHE_MAX_TTL_MS
): boolean {
  const slotStartMs = getWallClockSlotStartMsUtc(now);
  return timestampMs >= slotStartMs && now - timestampMs < ttlMs;
}

export function getWallClockEdgeTtlSeconds(bufferSeconds = 5, now = Date.now()): number {
  const nextSlotMs = getWallClockSlotStartMsUtc(now) + SERVER_CACHE_MAX_TTL_MS;
  const remainingSec = Math.floor((nextSlotMs - now) / 1000) - bufferSeconds;
  return Math.max(1, Math.min(595, remainingSec));
}

export function setEdgeCacheHeaders(res: any, edgeCacheSeconds: number) {
  if (typeof res?.setHeader === "function") {
    const swr = Math.min(30, Math.max(5, Math.floor(edgeCacheSeconds / 2)));
    res.setHeader(
      "Cache-Control",
      `public, max-age=0, must-revalidate, s-maxage=${edgeCacheSeconds}, stale-while-revalidate=${swr}`
    );
  }
}

export function sendJsonResponse(res: any, statusCode: number, payload: any, edgeCacheSeconds = 0) {
  if (statusCode === 200 && edgeCacheSeconds > 0) {
    setEdgeCacheHeaders(res, edgeCacheSeconds);
  } else {
    setNoCacheHeaders(res);
  }
  if (typeof res?.status === "function" && typeof res?.json === "function") {
    return res.status(statusCode).json(payload);
  }
  res.statusCode = statusCode;
  if (typeof res?.setHeader === "function") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  }
  res.end(JSON.stringify(payload));
}

export async function extractRequestParams(req: any): Promise<Record<string, any>> {
  const queryParams: Record<string, any> = {};

  if (req?.query && typeof req.query === "object") {
    Object.assign(queryParams, req.query);
  } else if (typeof req?.url === "string") {
    try {
      const urlObj = new URL(req.url, "http://localhost");
      urlObj.searchParams.forEach((value, key) => {
        queryParams[key] = value;
      });
    } catch {
      // Ignore malformed URL
    }
  }

  let bodyParams: Record<string, any> = {};
  if (req?.body && typeof req.body === "object") {
    bodyParams = req.body;
  } else if (typeof req?.body === "string" && req.body.trim()) {
    try {
      bodyParams = JSON.parse(req.body);
    } catch {
      // Ignore non-JSON string body
    }
  } else if (
    req &&
    typeof req.on === "function" &&
    req.readable &&
    req.method &&
    req.method !== "GET" &&
    req.method !== "HEAD"
  ) {
    try {
      const rawBody = await new Promise<string>((resolve) => {
        let data = "";
        const timer = setTimeout(() => resolve(data), 1500);
        req.on("data", (chunk: any) => {
          data += String(chunk);
        });
        req.on("end", () => {
          clearTimeout(timer);
          resolve(data);
        });
        req.on("error", () => {
          clearTimeout(timer);
          resolve("");
        });
      });
      if (rawBody && rawBody.trim().startsWith("{")) {
        bodyParams = JSON.parse(rawBody);
      }
    } catch {
      // Ignore body read error
    }
  }

  return { ...bodyParams, ...queryParams };
}

function safeReadTmp(filePath: string): string {
  try {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf-8");
    }
  } catch {
    // Ignore tmp read errors
  }
  return "";
}

function safeWriteTmp(filePath: string, content: string): void {
  try {
    fs.writeFileSync(filePath, content, "utf-8");
  } catch {
    // Ignore tmp write errors
  }
}

const SHEET_CSV_MEMORY_CACHE_MAX = 12;
const sheetCsvMemoryCache = new Map<string, { timestamp: number; csvText: string }>();
const sheetCsvInFlight = new Map<string, Promise<{ csvText: string; accessStatus: string }>>();

async function fetchSheetCsvCached(
  cacheKey: string,
  csvUrl: string,
  tmpPaths: string[],
  ttlMs: number,
  forceRefresh = false
): Promise<{ csvText: string; accessStatus: string }> {
  const now = Date.now();
  if (!forceRefresh) {
    const mem = sheetCsvMemoryCache.get(cacheKey);
    if (mem && isServerCacheFresh(mem.timestamp, now, ttlMs)) {
      return { csvText: mem.csvText, accessStatus: "live" };
    }

    for (const p of tmpPaths) {
      try {
        if (fs.existsSync(p)) {
          const stats = fs.statSync(p);
          if (isServerCacheFresh(stats.mtimeMs, now, ttlMs) && stats.size > 100) {
            const diskText = fs.readFileSync(p, "utf-8");
            if (diskText) {
              if (sheetCsvMemoryCache.size >= SHEET_CSV_MEMORY_CACHE_MAX) {
                const firstKey = sheetCsvMemoryCache.keys().next().value;
                if (firstKey) sheetCsvMemoryCache.delete(firstKey);
              }
              sheetCsvMemoryCache.set(cacheKey, { timestamp: stats.mtimeMs, csvText: diskText });
              return { csvText: diskText, accessStatus: "live" };
            }
          }
        }
      } catch {
        // Ignore tmp stat errors
      }
    }

    const existing = sheetCsvInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const run = async (): Promise<{ csvText: string; accessStatus: string }> => {
    let csvText = "";
    let accessStatus = "live";
    try {
      const response = await fetch(csvUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        }
      });
      if (response.ok) {
        const text = await response.text();
        if (text && !text.includes("<!DOCTYPE html") && !text.includes("accounts.google.com")) {
          csvText = text;
          if (tmpPaths[0]) safeWriteTmp(tmpPaths[0], csvText);
          if (sheetCsvMemoryCache.size >= SHEET_CSV_MEMORY_CACHE_MAX) {
            const firstKey = sheetCsvMemoryCache.keys().next().value;
            if (firstKey) sheetCsvMemoryCache.delete(firstKey);
          }
          sheetCsvMemoryCache.set(cacheKey, { timestamp: Date.now(), csvText });
        } else {
          accessStatus = "requires_share_permission";
        }
      } else {
        accessStatus = "requires_share_permission";
      }
    } catch (err) {
      console.warn("Could not fetch remote sheet, using cached fallback:", err);
      accessStatus = "network_fallback";
    }

    if (!csvText) {
      for (const p of tmpPaths) {
        csvText = safeReadTmp(p);
        if (csvText) break;
      }
    }

    return { csvText, accessStatus };
  };

  if (forceRefresh) {
    return run();
  }

  const promise = run().finally(() => {
    sheetCsvInFlight.delete(cacheKey);
  });
  sheetCsvInFlight.set(cacheKey, promise);
  return promise;
}

export function parseCSVRecords(csvText: string, includeEmptyRows = false): string[][] {
  const records: string[][] = [];
  const len = csvText.length;
  let currentRecord: string[] = [];
  let parts: string[] = [];
  let cellStart = 0;
  let inQuotes = false;
  let hasNonEmpty = false;

  const flushCell = (endIdx: number) => {
    const raw =
      parts.length > 0
        ? parts.join("") + csvText.slice(cellStart, endIdx)
        : csvText.slice(cellStart, endIdx);
    const trimmed = raw.trim();
    if (trimmed.length > 0) hasNonEmpty = true;
    currentRecord.push(trimmed);
    parts = [];
  };

  for (let i = 0; i < len; i++) {
    const code = csvText.charCodeAt(i);

    if (code === 34) {
      if (i > cellStart) parts.push(csvText.slice(cellStart, i));
      if (inQuotes && csvText.charCodeAt(i + 1) === 34) {
        parts.push('"');
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      cellStart = i + 1;
    } else if (code === 44 && !inQuotes) {
      flushCell(i);
      cellStart = i + 1;
    } else if ((code === 13 || code === 10) && !inQuotes) {
      flushCell(i);
      if (code === 13 && csvText.charCodeAt(i + 1) === 10) {
        i++;
      }
      cellStart = i + 1;
      if (includeEmptyRows || hasNonEmpty) {
        records.push(currentRecord);
      }
      currentRecord = [];
      hasNonEmpty = false;
    }
  }

  if (cellStart < len || parts.length > 0 || currentRecord.length > 0) {
    flushCell(len);
    if (includeEmptyRows || hasNonEmpty) {
      records.push(currentRecord);
    }
  }

  return records;
}

export function parseSpreadsheetInfo(
  inputUrlOrId: string,
  defaultGid = "0",
  defaultSpreadsheetId = "1pavvP7EtzMvHiIhCP5X_aoTVP5nLkV03Vw_IV0iQkxU"
): { spreadsheetId: string; gid: string } {
  let spreadsheetId = defaultSpreadsheetId;
  let gid = defaultGid;

  if (!inputUrlOrId) return { spreadsheetId, gid };

  const docMatch = inputUrlOrId.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (docMatch && docMatch[1]) {
    spreadsheetId = docMatch[1];
  } else if (!inputUrlOrId.includes("/") && inputUrlOrId.length > 20) {
    spreadsheetId = inputUrlOrId.trim();
  }

  const gidParamMatch = inputUrlOrId.match(/[?&]gid=([0-9]+)/) || inputUrlOrId.match(/#gid=([0-9]+)/);
  if (gidParamMatch && gidParamMatch[1]) {
    gid = gidParamMatch[1];
  }

  return { spreadsheetId, gid };
}

interface EvaluatedDriverScore {
  idName: string;
  safety: string;
  attendance: string;
  tenko: string;
  moboAct: string;
  opsIssue: string;
  problemRec: string;
  overallScore: string;
  category: string;
}

let evaluatedScoresCache: { timestamp: number; map: Map<string, EvaluatedDriverScore> } | null = null;

export async function getEvaluatedScoresMap(): Promise<Map<string, EvaluatedDriverScore>> {
  if (evaluatedScoresCache && Date.now() - evaluatedScoresCache.timestamp < 30 * 60 * 1000) {
    return evaluatedScoresCache.map;
  }

  const masterId = "1wQOoBdbZms8STQRaqNHGPmocfxrzVPnp-OJlWrGXKHw";
  const gid = "1899483729";
  const cachePath = "/tmp/sheet_eval_master.csv";
  let csvText = "";

  try {
    const res = await fetch(
      `https://docs.google.com/spreadsheets/d/${masterId}/export?format=csv&gid=${gid}`,
      {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
        signal: AbortSignal.timeout(2500)
      }
    );
    if (res.ok) {
      const text = await res.text();
      if (text && !text.includes("<!DOCTYPE html") && !text.includes("accounts.google.com")) {
        csvText = text;
        safeWriteTmp(cachePath, csvText);
      }
    }
  } catch (err) {
    console.warn("Could not fetch master evaluated sheet, falling back to local cache:", err);
  }

  if (!csvText) {
    csvText = safeReadTmp(cachePath);
  }

  const evalMap = new Map<string, EvaluatedDriverScore>();
  if (!csvText) {
    evaluatedScoresCache = { timestamp: Date.now(), map: evalMap };
    return evalMap;
  }

  const records = parseCSVRecords(csvText);
  for (let i = 1; i < records.length; i++) {
    const r = records[i];
    const idName = r[0] ? r[0].trim() : "";
    if (idName && idName.toLowerCase() !== "id_name") {
      const parts = idName.split(" - ");
      const nik = parts[0].trim();
      const entry: EvaluatedDriverScore = {
        idName,
        safety: r[2] ? r[2].trim() : "0,0%",
        attendance: r[3] ? r[3].trim() : "0,0%",
        tenko: r[4] ? r[4].trim() : "0,0%",
        moboAct: r[5] ? r[5].trim() : "0,0%",
        opsIssue: r[6] ? r[6].trim() : "0,0%",
        problemRec: r[7] ? r[7].trim() : "0,0%",
        overallScore: r[9] ? r[9].trim() : "50,00%",
        category: r[10] ? r[10].trim() : "Satisfaction"
      };
      if (nik) evalMap.set(nik, entry);
      evalMap.set(idName.toLowerCase(), entry);
    }
  }

  evaluatedScoresCache = { timestamp: Date.now(), map: evalMap };
  return evalMap;
}



const DRIVERS_RESPONSE_TTL_MS = SERVER_CACHE_MAX_TTL_MS;
const driversResponseCache = new Map<string, { timestamp: number; result: HttpResult }>();
const driversResponseInFlight = new Map<string, Promise<HttpResult>>();

export async function getDriversData(params: Record<string, any> = {}): Promise<HttpResult> {
  const defaultUrl =
    "https://docs.google.com/spreadsheets/d/1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM/edit?gid=2040949630#gid=2040949630";
  const targetUrl = (params.url || defaultUrl).toString().trim();
  const { spreadsheetId, gid } = parseSpreadsheetInfo(targetUrl, "2040949630", "1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM");
  const forceRefresh = params.refresh === "true" || params.refresh === true;
  const respCacheKey = `${spreadsheetId}:${gid}`;

  if (!forceRefresh) {
    const cached = driversResponseCache.get(respCacheKey);
    if (cached && isServerCacheFresh(cached.timestamp, Date.now(), DRIVERS_RESPONSE_TTL_MS)) {
      return cached.result;
    }
    const pending = driversResponseInFlight.get(respCacheKey);
    if (pending) return pending;
  }

  const runDrivers = async (): Promise<HttpResult> => {
  try {
    const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
    const { csvText, accessStatus } = await fetchSheetCsvCached(
      `live:${spreadsheetId}:${gid}`,
      csvUrl,
      [`/tmp/sheet_live_${spreadsheetId}_${gid}.csv`, "/tmp/sheet_helper_live.csv"],
      SERVER_CACHE_MAX_TTL_MS,
      forceRefresh
    );

    if (!csvText) {
      return {
        statusCode: 502,
        payload: { success: false, message: "Gagal mengambil data dari Google Sheets" }
      };
    }

    const rows = parseCSVRecords(csvText);
    const headerRow = rows[0] || [];
    const headerMap: Record<string, number> = {};
    headerRow.forEach((h, idx) => {
      headerMap[h.toLowerCase().trim()] = idx;
    });

    const getCol = (names: string[], fallback: number): number => {
      for (const n of names) {
        if (headerMap[n] !== undefined) return headerMap[n];
      }
      return fallback;
    };

    const hasUnifiedColumns =
      headerMap["group"] !== undefined ||
      headerMap["group2"] !== undefined ||
      headerMap["entity2"] !== undefined;

    const idNameIdx = getCol(["nama driver", "id_name", "driver", "name"], 0);
    const safetyIdx = getCol(["safety"], hasUnifiedColumns ? 1 : 2);
    const attendanceIdx = getCol(["attendance", "attandance"], hasUnifiedColumns ? 2 : 3);
    const tenkoIdx = getCol(["tenko"], hasUnifiedColumns ? 3 : 4);
    const moboActIdx = getCol(["mobo act", "mobo"], hasUnifiedColumns ? 4 : 5);
    const opsIssueIdx = getCol(["ops issue", "ops"], hasUnifiedColumns ? 5 : 6);
    const problemRecIdx = getCol(["problem rec", "problem"], hasUnifiedColumns ? 6 : 7);
    const overallScoreIdx = getCol(["overall score", "overall"], hasUnifiedColumns ? 8 : 9);
    const categoryIdx = getCol(["category", "kategori"], hasUnifiedColumns ? 9 : 10);
    const groupDriverIdx = getCol(["group", "group driver", "group_driver"], hasUnifiedColumns ? 11 : 1);
    const groupingIdx = getCol(["group2", "grouping"], hasUnifiedColumns ? 12 : 27);
    const entityIdx = getCol(["entity2", "entity"], hasUnifiedColumns ? 13 : 28);

    const lookupMap = new Map<string, { grouping: string; entity: string }>();
    rows.slice(1).forEach((row) => {
      const key = String(row[26] ?? "").trim();
      if (key && !lookupMap.has(key)) {
        const rawGrouping = (row[27] ?? "").trim();
        const rawEntity = (row[28] ?? "").trim();
        lookupMap.set(key, {
          grouping: rawGrouping || "#NA",
          entity: rawEntity || "#NA"
        });
      }
    });

    const hasUnifiedScores =
      headerMap["safety"] !== undefined &&
      (headerMap["overall score"] !== undefined || headerMap["overall"] !== undefined);
    const evalMap = hasUnifiedScores ? new Map() : await getEvaluatedScoresMap();

    const drivers: any[] = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const idName = row[idNameIdx] ? row[idNameIdx].trim() : "";
      if (!idName || idName.toLowerCase() === "id_name" || idName.toLowerCase() === "nama driver") continue;

      const rawGroup = (row[groupDriverIdx] || "").trim();
      let rawGrouping = (row[groupingIdx] || "").trim();
      let rawEntity = (row[entityIdx] || "").trim();

      if (!rawGrouping || rawGrouping === "#NA" || rawGrouping === "#N/A") {
        const lookup = lookupMap.get(rawGroup);
        if (lookup?.grouping && lookup.grouping !== "#NA") {
          rawGrouping = lookup.grouping;
        }
      }
      if (!rawEntity || rawEntity === "#NA" || rawEntity === "#N/A") {
        const lookup = lookupMap.get(rawGroup);
        if (lookup?.entity && lookup.entity !== "#NA") {
          rawEntity = lookup.entity;
        }
      }

      if (!rawGrouping || rawGrouping === "#NA" || rawGrouping === "#N/A") {
        rawGrouping = rawGroup.split("-")[0]?.trim() || "Umum";
      }
      if (!rawEntity || rawEntity === "#NA" || rawEntity === "#N/A") {
        rawEntity = rawGroup.toLowerCase().includes("petra")
          ? "PETRA"
          : rawGroup.toLowerCase().includes("energi")
            ? "PANCARAN ENERGI TRANSPORT"
            : "PDT";
      }

      const nik = idName.split(" - ")[0].trim();
      const evalScore = evalMap.get(nik) || evalMap.get(idName.toLowerCase());

      const safety =
        row[safetyIdx] && row[safetyIdx].trim()
          ? row[safetyIdx].trim()
          : evalScore
            ? evalScore.safety
            : "0,0%";
      const attendance =
        row[attendanceIdx] && row[attendanceIdx].trim()
          ? row[attendanceIdx].trim()
          : evalScore
            ? evalScore.attendance
            : "0,0%";
      const tenko =
        row[tenkoIdx] && row[tenkoIdx].trim()
          ? row[tenkoIdx].trim()
          : evalScore
            ? evalScore.tenko
            : "100,0%";
      const moboAct =
        row[moboActIdx] && row[moboActIdx].trim()
          ? row[moboActIdx].trim()
          : evalScore
            ? evalScore.moboAct
            : "0,0%";
      const opsIssue =
        row[opsIssueIdx] && row[opsIssueIdx].trim()
          ? row[opsIssueIdx].trim()
          : evalScore
            ? evalScore.opsIssue
            : "100,0%";
      const problemRec =
        row[problemRecIdx] && row[problemRecIdx].trim()
          ? row[problemRecIdx].trim()
          : evalScore
            ? evalScore.problemRec
            : "100,0%";
      const overallScore =
        row[overallScoreIdx] && row[overallScoreIdx].trim()
          ? row[overallScoreIdx].trim()
          : evalScore
            ? evalScore.overallScore
            : "50,00%";
      const category =
        row[categoryIdx] && row[categoryIdx].trim()
          ? row[categoryIdx].trim()
          : evalScore
            ? evalScore.category
            : "Satisfaction";

      drivers.push({
        idName,
        groupDriver: rawGroup || "-",
        grouping: rawGrouping,
        entity: rawEntity,
        safety,
        attendance,
        tenko,
        moboAct,
        opsIssue,
        problemRec,
        overallScore,
        category
      });
    }

    const result: HttpResult = {
      statusCode: 200,
      payload: {
        success: true,
        spreadsheetId,
        sheetUrl: targetUrl,
        sheetName: "Sheet_Helper",
        gid,
        accessStatus,
        lastSync: new Date().toISOString(),
        total: drivers.length,
        data: drivers
      }
    };
    if (drivers.length > 0) {
      driversResponseCache.set(respCacheKey, { timestamp: Date.now(), result });
    }
    return result;
  } catch (e: any) {
    console.error("Error in /api/drivers:", e);
    return {
      statusCode: 500,
      payload: { success: false, error: e?.message || String(e) }
    };
  }
  };

  if (forceRefresh) return runDrivers();
  const promise = runDrivers().finally(() => {
    driversResponseInFlight.delete(respCacheKey);
  });
  driversResponseInFlight.set(respCacheKey, promise);
  return promise;
}

const DRIVER_PERF_TTL_MS = SERVER_CACHE_MAX_TTL_MS;
const driverPerfCache = new Map<string, { timestamp: number; result: HttpResult }>();
const driverPerfInFlight = new Map<string, Promise<HttpResult>>();

export async function getDriverPerformanceData(params: Record<string, any> = {}): Promise<HttpResult> {
  const defaultSheetUrl =
    "https://docs.google.com/spreadsheets/d/1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM/edit?gid=2040949630#gid=2040949630";
  const sheetUrl = (params.url || defaultSheetUrl).toString().trim();

  const { spreadsheetId, gid } = parseSpreadsheetInfo(
    sheetUrl,
    "2040949630",
    "1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM"
  );
  const forceRefresh = params.refresh === "true" || params.refresh === true;
  const queryGarage = (params.garage || "").toString().trim();
  const queryEntity = (params.entity || "").toString().trim();
  const queryGroupDriver = (params.groupDriver || params.group || "").toString().trim();
  const respCacheKey = `${spreadsheetId}:${gid}:${queryGarage}:${queryEntity}:${queryGroupDriver}`;

  if (!forceRefresh) {
    const cached = driverPerfCache.get(respCacheKey);
    if (cached && isServerCacheFresh(cached.timestamp, Date.now(), DRIVER_PERF_TTL_MS)) {
      return cached.result;
    }
    const pending = driverPerfInFlight.get(respCacheKey);
    if (pending) return pending;
  }

  const runPerf = async (): Promise<HttpResult> => {
  try {
    const csvUrl = `https://docs.google.com/spreadsheets/d/${
      spreadsheetId || "1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM"
    }/export?format=csv&gid=${gid || "2040949630"}`;

    const parsePctValue = (val: any): number | null => {
      if (typeof val === "number") return isNaN(val) ? null : val;
      if (val === null || val === undefined) return null;
      const s = String(val).replace(/%/g, "").replace(/,/g, ".").trim();
      if (s === "" || s === "-" || s.toLowerCase() === "null") return null;
      const num = parseFloat(s);
      return isNaN(num) ? null : num;
    };

    const splitIdAndName = (str: string): { id: string; name: string } => {
      const cleaned = (str || "").trim();
      if (cleaned.includes(" - ")) {
        const parts = cleaned.split(" - ");
        return { id: parts[0].trim(), name: parts.slice(1).join(" - ").trim() };
      }
      if (cleaned.includes("-")) {
        const parts = cleaned.split("-");
        return { id: parts[0].trim(), name: parts.slice(1).join("-").trim() };
      }
      return { id: "", name: cleaned };
    };

    const { csvText } = await fetchSheetCsvCached(
      `live:${spreadsheetId}:${gid}`,
      csvUrl,
      [`/tmp/sheet_live_${spreadsheetId}_${gid}.csv`, "/tmp/sheet_helper_live.csv"],
      SERVER_CACHE_MAX_TTL_MS,
      forceRefresh
    );

    const allDriverList: { id: string; name: string; group: string; group2: string; entity: string }[] = [];
    const sheetHelperList: any[] = [];

    let hasUnifiedSheet = false;
    const rawCsvRowsWithEmpty = csvText ? parseCSVRecords(csvText, true) : [];
    if (rawCsvRowsWithEmpty.length > 0) {
      const rows = rawCsvRowsWithEmpty.filter((r) => r.some((c) => c.length > 0));
      const headerRow = rows[0] || [];
      const headerMap: Record<string, number> = {};
      headerRow.forEach((h, idx) => {
        headerMap[h.toLowerCase().trim()] = idx;
      });

      const getCol = (names: string[], fallback: number): number => {
        for (const n of names) {
          if (headerMap[n] !== undefined) return headerMap[n];
        }
        return fallback;
      };

      const hasUnifiedColumns =
        headerMap["group"] !== undefined ||
        headerMap["group2"] !== undefined ||
        headerMap["entity2"] !== undefined;
      const idNameIdx = getCol(["nama driver", "id_name", "driver", "name"], 0);

      if (headerMap["nama driver"] !== undefined || headerMap["id_name"] !== undefined) {
        hasUnifiedSheet = true;
        const safetyIdx = getCol(["safety"], hasUnifiedColumns ? 1 : 2);
        const attendanceIdx = getCol(["attendance", "attandance"], hasUnifiedColumns ? 2 : 3);
        const tenkoIdx = getCol(["tenko"], hasUnifiedColumns ? 3 : 4);
        const moboActIdx = getCol(["mobo act", "mobo"], hasUnifiedColumns ? 4 : 5);
        const opsIssueIdx = getCol(["ops issue", "ops"], hasUnifiedColumns ? 5 : 6);
        const problemRecIdx = getCol(["problem rec", "problem"], hasUnifiedColumns ? 6 : 7);
        const overallScoreIdx = getCol(["overall score", "overall"], hasUnifiedColumns ? 8 : 9);
        const categoryIdx = getCol(["category", "kategori"], hasUnifiedColumns ? 9 : 10);
        const groupDriverIdx = getCol(["group", "group driver", "group_driver"], hasUnifiedColumns ? 11 : 1);
        const groupingIdx = getCol(["group2", "grouping"], hasUnifiedColumns ? 12 : 27);
        const entityIdx = getCol(["entity2", "entity"], hasUnifiedColumns ? 13 : 28);

        const lookupMap = new Map<string, { grouping: string; entity: string }>();
        rows.slice(1).forEach((row) => {
          const key = String(row[26] ?? "").trim();
          if (key && !lookupMap.has(key)) {
            lookupMap.set(key, {
              grouping: (row[27] ?? "").trim(),
              entity: (row[28] ?? "").trim()
            });
          }
        });

        for (let idx = 1; idx < rows.length; idx++) {
          const row = rows[idx];
          const idName = row[idNameIdx] ? row[idNameIdx].trim() : "";
          if (!idName || idName.toLowerCase() === "id_name" || idName.toLowerCase() === "nama driver") continue;

          const groupDriver = (row[groupDriverIdx] || "").trim();
          let grouping = (row[groupingIdx] || "").trim();
          let entityVal = (row[entityIdx] || "").trim();

          if (grouping === "#NA" || grouping === "#N/A") grouping = "";
          if (entityVal === "#NA" || entityVal === "#N/A") entityVal = "";

          if (!grouping && groupDriver) {
            const lk = lookupMap.get(groupDriver);
            if (lk?.grouping && lk.grouping !== "#NA") grouping = lk.grouping;
            else grouping = groupDriver.split("-")[0]?.trim() || "Umum";
          }
          if (!entityVal && groupDriver) {
            const lk = lookupMap.get(groupDriver);
            if (lk?.entity && lk.entity !== "#NA") entityVal = lk.entity;
            else {
              entityVal = groupDriver.toLowerCase().includes("petra")
                ? "PETRA"
                : groupDriver.toLowerCase().includes("energi")
                  ? "PANCARAN ENERGI TRANSPORT"
                  : "PDT";
            }
          }

          const safetyStr = row[safetyIdx] && row[safetyIdx].trim() ? row[safetyIdx].trim() : "0.0%";
          const attendanceStr = row[attendanceIdx] && row[attendanceIdx].trim() ? row[attendanceIdx].trim() : "0.0%";
          const tenkoStr = row[tenkoIdx] && row[tenkoIdx].trim() ? row[tenkoIdx].trim() : "100.0%";
          const moboActStr = row[moboActIdx] && row[moboActIdx].trim() ? row[moboActIdx].trim() : "0.0%";
          const opsIssueStr = row[opsIssueIdx] && row[opsIssueIdx].trim() ? row[opsIssueIdx].trim() : "100.0%";
          const problemRecStr = row[problemRecIdx] && row[problemRecIdx].trim() ? row[problemRecIdx].trim() : "100.0%";
          const overallStr = row[overallScoreIdx] && row[overallScoreIdx].trim() ? row[overallScoreIdx].trim() : "50.00%";
          const categoryStr = row[categoryIdx] && row[categoryIdx].trim() ? row[categoryIdx].trim() : "Satisfaction";

          const safetyNum = parsePctValue(safetyStr) ?? 0;
          const attendanceNum = parsePctValue(attendanceStr) ?? 0;
          const tenkoNum = parsePctValue(tenkoStr) ?? 0;
          const moboActNum = parsePctValue(moboActStr) ?? 0;
          const opsIssueNum = parsePctValue(opsIssueStr) ?? 0;
          const problemRecNum = parsePctValue(problemRecStr) ?? 0;
          const overallNum = parsePctValue(overallStr) ?? 50.0;

          sheetHelperList.push({
            idName,
            groupDriver: groupDriver || "-",
            group: groupDriver || "-",
            grouping: grouping || "-",
            group2: grouping || "-",
            entity: entityVal || "-",
            entity2: entityVal || "-",
            safety: safetyStr,
            attendance: attendanceStr,
            tenko: tenkoStr,
            moboAct: moboActStr,
            opsIssue: opsIssueStr,
            problemRec: problemRecStr,
            safetyNum,
            attendanceNum,
            tenkoNum,
            moboActNum,
            opsIssueNum,
            problemRecNum,
            driverAvgScore: overallNum,
            driverAvgFormatted: overallStr,
            sheetOverallScore: overallStr,
            overallScore: overallStr,
            sheetCategory: categoryStr,
            category: categoryStr
          });

          const parsedId = splitIdAndName(idName);
          allDriverList.push({
            id: parsedId.id || idName,
            name: idName,
            group: groupDriver,
            group2: grouping,
            entity: entityVal
          });
        }
      }
    }

    let paramCsv: string = "";
    if (!hasUnifiedSheet) {
      let dataDriverCsv = "";
      try {
        const dataDriverUrl = `https://docs.google.com/spreadsheets/d/${
          spreadsheetId || "1NlUpv_imyYijuCQ2jmQbcZVZr7-H7B_zJmHPimV83Ok"
        }/export?format=csv&gid=1112335783`;
        const ddRes = await fetch(dataDriverUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
        });
        if (ddRes.ok) {
          const text = await ddRes.text();
          if (text && !text.includes("<!DOCTYPE html")) {
            dataDriverCsv = text;
            safeWriteTmp("/tmp/sheet_data_driver.csv", dataDriverCsv);
          }
        }
      } catch {
        dataDriverCsv = safeReadTmp("/tmp/sheet_data_driver.csv");
      }
      if (!dataDriverCsv) {
        dataDriverCsv = safeReadTmp("/tmp/sheet_data_driver.csv");
      }

      if (dataDriverCsv) {
        const ddRows = parseCSVRecords(dataDriverCsv, true);
        for (let idx = 1; idx < ddRows.length; idx++) {
          const row = ddRows[idx];
          if (row[0] && row[1]) {
            allDriverList.push({
              id: row[0].trim(),
              name: row[1].trim(),
              group: row[2] ? row[2].trim() : "",
              group2: row[3] ? row[3].trim() : "",
              entity: row[4] ? row[4].trim() : ""
            });
          }
        }
      }

      let helperCsv = "";
      try {
        const helperUrl = `https://docs.google.com/spreadsheets/d/${
          spreadsheetId || "1NlUpv_imyYijuCQ2jmQbcZVZr7-H7B_zJmHPimV83Ok"
        }/export?format=csv&gid=1216460076`;
        const helperRes = await fetch(helperUrl, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
        });
        if (helperRes.ok) {
          const text = await helperRes.text();
          if (text && !text.includes("<!DOCTYPE html")) {
            helperCsv = text;
            safeWriteTmp("/tmp/sheet_helper.csv", helperCsv);
          }
        }
      } catch {
        helperCsv = safeReadTmp("/tmp/sheet_helper.csv");
      }
      if (!helperCsv) {
        helperCsv = safeReadTmp("/tmp/sheet_helper.csv");
      }

      if (helperCsv) {
        const helperRows = parseCSVRecords(helperCsv, true);
        for (let idx = 1; idx < helperRows.length; idx++) {
          const row = helperRows[idx];
          const idName = row[0] ? row[0].trim() : "";
          if (idName && idName.toLowerCase() !== "id_name") {
            const safetyStr = row[2] ? row[2].trim() : "0,0%";
            const attendanceStr = row[3] ? row[3].trim() : "0,0%";
            const tenkoStr = row[4] ? row[4].trim() : "0,0%";
            const moboActStr = row[5] ? row[5].trim() : "0,0%";
            const opsIssueStr = row[6] ? row[6].trim() : "0,0%";
            const problemRecStr = row[7] ? row[7].trim() : "0,0%";
            const overallStr =
              row[9] && row[9].trim()
                ? row[9].trim()
                : row[8] && row[8].trim()
                  ? row[8].trim()
                  : "50,00%";
            const groupDriver = row[1] ? row[1].trim() : "";
            const categoryStr = row[10] ? row[10].trim() : "Satisfaction";

            sheetHelperList.push({
              idName,
              groupDriver: groupDriver || "-",
              grouping: groupDriver.split("-")[0]?.trim() || "Umum",
              entity: groupDriver.toLowerCase().includes("petra") ? "PETRA" : "PDT",
              safety: safetyStr,
              attendance: attendanceStr,
              tenko: tenkoStr,
              moboAct: moboActStr,
              opsIssue: opsIssueStr,
              problemRec: problemRecStr,
              safetyNum: parsePctValue(safetyStr) ?? 0,
              attendanceNum: parsePctValue(attendanceStr) ?? 0,
              tenkoNum: parsePctValue(tenkoStr) ?? 0,
              moboActNum: parsePctValue(moboActStr) ?? 0,
              opsIssueNum: parsePctValue(opsIssueStr) ?? 0,
              problemRecNum: parsePctValue(problemRecStr) ?? 0,
              driverAvgScore: parsePctValue(overallStr) ?? 50.0,
              driverAvgFormatted: overallStr,
              sheetOverallScore: overallStr,
              overallScore: overallStr,
              sheetCategory: categoryStr,
              category: categoryStr
            });
          }
        }
      }
    }

    const dropGarasi: string[] = [];
    const dropGroup: string[] = [];
    const garageGroupMapping: { garage: string; group: string; entity: string }[] = [];
    const scoreCategories: { point: string; value: string; note?: string }[] = [];
    const monthsList: string[] = [];

    if (paramCsv) {
      const lines = paramCsv.split("\n");
      lines.slice(1).forEach((l) => {
        const parts = l.split(",").map((p) => p.trim());
        if (parts[0] && !monthsList.includes(parts[0])) monthsList.push(parts[0]);
        if (parts[2] && parts[3] && parts[4]) {
          garageGroupMapping.push({
            garage: parts[2],
            group: parts[3],
            entity: parts[4]
          });
        }
        if (parts[7] && !dropGarasi.includes(parts[7])) {
          dropGarasi.push(parts[7]);
        }
        if (parts[8] && !dropGroup.includes(parts[8])) {
          dropGroup.push(parts[8]);
        }
        if (parts[10] && parts[11]) {
          scoreCategories.push({
            point: parts[10],
            value: parts[11],
            note: parts[12] || undefined
          });
        }
      });
    }

    if (dropGarasi.length === 0) {
      dropGarasi.push(
        "Garasi Cikarang",
        "Garasi Babek",
        "Garasi TM",
        "Garasi MDL",
        "Garasi Karawang",
        "Garasi Bidara"
      );
    }
    if (dropGroup.length === 0) {
      dropGroup.push("Backup PDT", "Yusen", "PDT Reguler TOYOTA");
    }
    if (garageGroupMapping.length === 0) {
      garageGroupMapping.push(
        { garage: "Garasi Cikarang", group: "Backup SGL Box", entity: "PDT" },
        { garage: "Garasi Babek", group: "Backup MAERSK", entity: "PDT" },
        { garage: "Garasi TM", group: "Backup PDT", entity: "PDT" },
        { garage: "Garasi MDL", group: "BDP", entity: "PDT" },
        { garage: "Garasi Bidara", group: "Backup IKPP", entity: "PETRA" },
        { garage: "Garasi TM", group: "Backup PETRA", entity: "PETRA" },
        { garage: "Garasi Cikarang", group: "CGS", entity: "PDT" },
        { garage: "Garasi MDL", group: "DSV", entity: "PDT" },
        { garage: "Garasi MDL", group: "PDT Reguler Box", entity: "PDT" },
        { garage: "Garasi Karawang", group: "HMMI", entity: "PDT" },
        { garage: "Garasi Bidara", group: "IKPP Jakarta", entity: "PETRA" },
        { garage: "Garasi Karawang", group: "Interplant TOYOTA", entity: "PDT" },
        { garage: "Garasi Karawang", group: "KALOG", entity: "PDT" },
        { garage: "Garasi Babek", group: "MAERSK", entity: "PDT" },
        { garage: "Garasi Bidara", group: "IKK PINDODELI", entity: "PDT" },
        { garage: "Garasi TM", group: "PETRA Reguler", entity: "PETRA" },
        { garage: "Garasi MDL", group: "PDT Reguler", entity: "PDT" },
        { garage: "Garasi TM", group: "PETRA Halliburton", entity: "PETRA" },
        { garage: "Garasi Cikarang", group: "SGL Trailer", entity: "PDT" },
        { garage: "Garasi Cikarang", group: "SGL Box", entity: "PDT" },
        { garage: "Garasi TM", group: "Yusen", entity: "PDT" },
        { garage: "Garasi TM", group: "PDT Reguler TOYOTA", entity: "PDT" }
      );
    }

    let entity = queryEntity || "PDT";
    let startDate = "01/03/2026";
    let endDate = "31/07/2026";
    let garage = queryGarage || "Garasi TM";
    let groupDriver = queryGroupDriver || "Yusen";
    const topDrivers: any[] = [];
    const bottomDrivers: any[] = [];

    if (rawCsvRowsWithEmpty.length > 0) {
      const rows = rawCsvRowsWithEmpty;
      let inTop5 = false;
      let inBottom3 = false;

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const rowStr = r.join(" ");

        if (r.some((c) => c.includes("Entity :"))) {
          const nextR = rows[i + 1] || [];
          for (let j = 0; j < r.length; j++) {
            if (r[j].includes("Entity :") && nextR[j] && !queryEntity) entity = nextR[j];
            if (r[j].includes("Period Range :") && nextR[j]) {
              startDate = nextR[j];
              if (nextR[j + 2]) endDate = nextR[j + 2];
            }
            if (r[j].includes("Garage :") && nextR[j] && !queryGarage) garage = nextR[j];
            if (r[j].includes("Group Driver :") && nextR[j] && !queryGroupDriver) groupDriver = nextR[j];
          }
        }

        if (rowStr.includes("Top 5 - Leaderboard")) {
          inTop5 = true;
          inBottom3 = false;
          continue;
        }
        if (rowStr.includes("Bottom 3 - Leaderboard")) {
          inTop5 = false;
          inBottom3 = true;
          continue;
        }

        if (inTop5) {
          if (r.some((c) => c === "Rank")) continue;
          const clean = r.filter((c) => c !== "");
          if (clean.length >= 8 && /^\d+$/.test(clean[0])) {
            topDrivers.push({
              rank: parseInt(clean[0], 10),
              nikName: clean[1],
              safety: clean[2],
              attendance: clean[3],
              tenko: clean[4],
              moboAct: clean[5],
              opsIssue: clean[6],
              problemRec: clean[7],
              overallScore: clean[8],
              status: clean[clean.length - 1] || "Best"
            });
          }
        }

        if (inBottom3) {
          if (r.some((c) => c === "Rank")) continue;
          const clean = r.filter((c) => c !== "");
          if (clean.length > 0) {
            bottomDrivers.push({
              rank: clean[0] || "-",
              nikName: clean[1] || "Data tidak ditemukan",
              safety: clean[2] || "-",
              attendance: clean[3] || "-",
              tenko: clean[4] || "-",
              moboAct: clean[5] || "-",
              opsIssue: clean[6] || "-",
              problemRec: clean[7] || "-",
              overallScore: clean[8] || "-",
              status: clean[9] || "-"
            });
          }
        }
      }
    }

    const activeDropGroup = garageGroupMapping
      .filter((m) => m.garage === garage && (entity === "Semua" || m.entity === entity))
      .map((m) => m.group);

    const uniqueActiveDropGroup = Array.from(
      new Set(
        activeDropGroup.length > 0
          ? activeDropGroup
          : garage === "Garasi TM"
            ? dropGroup
            : garageGroupMapping.filter((m) => m.garage === garage).map((m) => m.group)
      )
    );

    const trendPerformance = [
      { month: "Maret", score: 88.0 },
      { month: "April", score: 92.0 },
      { month: "Mei", score: 91.0 },
      { month: "Juni", score: 92.5 },
      { month: "Juli", score: 89.0 }
    ];

    const overallPerformance = [
      { name: "Best", value: 51.0, color: "#2563eb" },
      { name: "Good", value: 49.0, color: "#22c55e" }
    ];

    const kpiMetrics = [
      { name: "Safety", value: 39.3 },
      { name: "Attendance", value: 96.0 },
      { name: "Tenko", value: 100.0 },
      { name: "Mobo Act", value: 77.4 },
      { name: "Ops Issue", value: 99.6 },
      { name: "Problem Rec", value: 94.9 }
    ];

    const groupToMapping = new Map<string, { garage: string; entity: string }>();
    garageGroupMapping.forEach((m) => {
      if (m.group) {
        groupToMapping.set(m.group.toLowerCase().trim(), {
          garage: m.garage.trim(),
          entity: m.entity.trim()
        });
      }
    });

    sheetHelperList.forEach((d) => {
      const grp = d.grouping || d.group;
      if (grp && grp !== "#NA" && grp !== "-") {
        const lower = grp.toLowerCase().trim();
        if (!groupToMapping.has(lower)) {
          const ent = d.entity && d.entity !== "#NA" ? d.entity : "PDT";
          groupToMapping.set(lower, { garage: "Garasi TM", entity: ent });
          garageGroupMapping.push({ garage: "Garasi TM", group: grp, entity: ent });
        }
      }
    });

    const enrichedDriverList = allDriverList.map((d) => {
      const g2Key = (d.group2 || "").toLowerCase().trim();
      const mapped = groupToMapping.get(g2Key);
      let dGarage = mapped ? mapped.garage : "Garasi TM";
      let dEntity =
        d.entity && d.entity !== "#N/A" && d.entity !== "#NA"
          ? d.entity
          : mapped
            ? mapped.entity
            : "PDT";

      if (!dGarage && d.group) {
        const rawLower = d.group.toLowerCase();
        for (const [grp, info] of groupToMapping.entries()) {
          if (rawLower.includes(grp)) {
            dGarage = info.garage;
            if (!dEntity || dEntity === "#NA") dEntity = info.entity;
            break;
          }
        }
      }

      return {
        id: d.id,
        name: d.name,
        rawGroup: d.group,
        group: d.group2 && d.group2 !== "#N/A" && d.group2 !== "#NA" ? d.group2 : d.group,
        group2: d.group2,
        entity: dEntity || "PDT",
        garage: dGarage || "Garasi TM"
      };
    });

    const targetEntity = (queryEntity !== undefined && queryEntity !== "" ? queryEntity : entity).trim();
    const targetGarage = (queryGarage !== undefined && queryGarage !== "" ? queryGarage : garage).trim();
    const targetGroup = (queryGroupDriver !== undefined && queryGroupDriver !== "" ? queryGroupDriver : groupDriver).trim();

    const normTargetEntity = targetEntity.toLowerCase().trim();
    const normTargetGarage = targetGarage.toLowerCase().trim();
    const normTargetGroup = targetGroup.toLowerCase().trim();

    const isAll = (v: string) =>
      !v || v.toLowerCase() === "all" || v.toLowerCase() === "semua" || v.toLowerCase() === "(all)";

    const matchedDrivers = enrichedDriverList.filter((d) => {
      const matchEntity = isAll(normTargetEntity) || (d.entity && d.entity.toLowerCase().trim() === normTargetEntity);
      const matchGarage = isAll(normTargetGarage) || (d.garage && d.garage.toLowerCase().trim() === normTargetGarage);
      const matchGroup =
        isAll(normTargetGroup) ||
        (d.group && d.group.toLowerCase().trim() === normTargetGroup) ||
        (d.group2 && d.group2.toLowerCase().trim() === normTargetGroup) ||
        (d.rawGroup && d.rawGroup.toLowerCase().trim() === normTargetGroup);
      return matchEntity && matchGarage && matchGroup;
    });

    const parseValue = (val: any): number | null => {
      if (val === null || val === undefined || String(val).trim() === "") return null;
      const strVal = String(val).replace("%", "").replace(",", ".");
      const num = parseFloat(strVal);
      return isNaN(num) ? null : num;
    };

    const helperByRaw = new Map<string, any>();
    const helperById = new Map<string, any>();
    const helperByPureName = new Map<string, any>();
    const helperByFirstToken = new Map<string, any>();
    for (const h of sheetHelperList) {
      const hRaw = (h.idName || "").toLowerCase().trim();
      const parsedH = splitIdAndName(h.idName || "");
      const hParsedId = parsedH.id.toLowerCase().trim();
      const hPureName = parsedH.name.toLowerCase().trim();
      const firstTok = hRaw.split(/[\s-]+/)[0]?.trim() || "";
      if (hRaw && !helperByRaw.has(hRaw)) helperByRaw.set(hRaw, h);
      if (hParsedId && !helperById.has(hParsedId)) helperById.set(hParsedId, h);
      if (hPureName && !helperByPureName.has(hPureName)) helperByPureName.set(hPureName, h);
      if (firstTok && !helperByFirstToken.has(firstTok)) helperByFirstToken.set(firstTok, h);
    }

    const matchedWithHelperScores = matchedDrivers
      .map((d) => {
        const dRaw = (d.name || "").toLowerCase().trim();
        const dDirectId = (d.id || "").toLowerCase().trim();
        const parsedD = splitIdAndName(d.name || "");
        const dParsedId = parsedD.id.toLowerCase().trim() || dDirectId;
        const dPureName = parsedD.name.toLowerCase().trim();

        const helperMatch =
          helperByRaw.get(dRaw) ||
          (dParsedId ? helperById.get(dParsedId) : undefined) ||
          (dDirectId ? helperById.get(dDirectId) : undefined) ||
          (dPureName ? helperByPureName.get(dPureName) : undefined) ||
          (dDirectId ? helperByFirstToken.get(dDirectId) : undefined);

        if (!helperMatch) return null;

        const scores = [
          parseValue(helperMatch.safety),
          parseValue(helperMatch.attendance),
          parseValue(helperMatch.tenko),
          parseValue(helperMatch.moboAct),
          parseValue(helperMatch.opsIssue),
          parseValue(helperMatch.problemRec)
        ].filter((v) => v !== null) as number[];

        let calculatedScore: number | null = null;
        if (scores.length > 0) {
          calculatedScore = scores.reduce((a, b) => a + b, 0) / scores.length;
        }

        const overallScore = parseValue(helperMatch["Overall Score"] || helperMatch.overallScore);
        const finalScore = calculatedScore !== null ? calculatedScore : overallScore;

        return finalScore !== null ? { ...helperMatch, driverMeta: d, driverAvgScore: finalScore } : null;
      })
      .filter(Boolean) as any[];

    const deduplicatedMap = new Map<string, any>();
    matchedWithHelperScores.forEach((item) => {
      const id = item.driverMeta.id;
      if (!deduplicatedMap.has(id)) {
        deduplicatedMap.set(id, item);
      }
    });
    const uniqueMatchedWithHelperScores = Array.from(deduplicatedMap.values());

    const uniqueMatchedDriversSet = new Set(matchedDrivers.map((d) => d.id));
    const uniqueTotalDrivers = uniqueMatchedDriversSet.size;

    const summaryKpi = {
      totalDrivers: uniqueTotalDrivers,
      totalDriversLabel: uniqueTotalDrivers === 0 ? "Pengemudi Ditemukan" : "Pengemudi Aktif",
      averageScore: "-",
      averageScoreCategory: "-",
      needAttention: 0,
      needAttentionLabel: uniqueTotalDrivers === 0 ? "-" : "Nol Pelanggaran Berat"
    };

    if (uniqueTotalDrivers === 0) {
      summaryKpi.totalDrivers = 0;
      summaryKpi.totalDriversLabel = "Pengemudi Ditemukan";
      summaryKpi.averageScore = "-";
      summaryKpi.averageScoreCategory = "-";
      summaryKpi.needAttention = 0;
      summaryKpi.needAttentionLabel = "-";
      topDrivers.length = 0;
      bottomDrivers.length = 0;
    } else {
      if (uniqueMatchedWithHelperScores.length > 0) {
        const totalScores = uniqueMatchedWithHelperScores.reduce((acc, h) => acc + h.driverAvgScore, 0);
        const overallAverage = totalScores / uniqueMatchedWithHelperScores.length;
        const formattedScore = overallAverage.toFixed(2).replace(".", ",") + "%";

        let categoryText = "Perlu Perhatian";
        if (overallAverage >= 90) categoryText = "Sangat Baik";
        else if (overallAverage >= 80) categoryText = "Baik";

        summaryKpi.averageScore = formattedScore;
        summaryKpi.averageScoreCategory = categoryText;

        const sortedHelper = [...uniqueMatchedWithHelperScores].sort((a, b) => b.driverAvgScore - a.driverAvgScore);

        topDrivers.length = 0;
        sortedHelper.slice(0, 5).forEach((item, idx) => {
          topDrivers.push({
            rank: idx + 1,
            nikName: item.idName,
            safety: item.safety,
            attendance: item.attendance,
            tenko: item.tenko,
            moboAct: item.moboAct,
            opsIssue: item.opsIssue,
            problemRec: item.problemRec,
            overallScore: item.driverAvgFormatted,
            status: item.driverAvgScore >= 85 ? "Best" : item.driverAvgScore >= 70 ? "Good" : "Satisfaction"
          });
        });

        bottomDrivers.length = 0;
        const bottomSlice = [...uniqueMatchedWithHelperScores]
          .sort((a, b) => a.driverAvgScore - b.driverAvgScore)
          .slice(0, 3);
        bottomSlice.forEach((item, idx) => {
          bottomDrivers.push({
            rank: uniqueMatchedWithHelperScores.length - idx,
            nikName: item.idName,
            safety: item.safety,
            attendance: item.attendance,
            tenko: item.tenko,
            moboAct: item.moboAct,
            opsIssue: item.opsIssue,
            problemRec: item.problemRec,
            overallScore: item.driverAvgFormatted,
            status: item.driverAvgScore >= 85 ? "Best" : item.driverAvgScore >= 70 ? "Good" : "Need Improvement"
          });
        });
      } else {
        summaryKpi.averageScore = "-";
        summaryKpi.averageScoreCategory = "-";
        topDrivers.length = 0;
        bottomDrivers.length = 0;
      }

      if (bottomDrivers.length === 0 && matchedDrivers.length > 0) {
        bottomDrivers.push({
          rank: "-",
          nikName: "Data tidak ditemukan",
          safety: "-",
          attendance: "-",
          tenko: "-",
          moboAct: "-",
          opsIssue: "-",
          problemRec: "-",
          overallScore: "-",
          status: "-"
        });
      }
    }

    const result: HttpResult = {
      statusCode: 200,
      payload: {
        success: true,
        source: csvText ? "live_google_sheets" : "cached_fallback",
        spreadsheetUrl: defaultSheetUrl,
        fetchedAt: new Date().toISOString(),
        filters: {
          entity,
          startDate,
          endDate,
          garage,
          groupDriver
        },
        masterDropdowns: {
          entities: Array.from(
            new Set(["PDT", "PETRA", ...sheetHelperList.map((d) => d.entity || "")])
          )
            .filter((e) => e && e !== "#NA" && e !== "#N/A" && e !== "-")
            .sort(),
          garages: dropGarasi,
          dropGroup: Array.from(
            new Set([...dropGroup, ...sheetHelperList.map((d) => d.grouping || "")])
          )
            .filter((g) => g && g !== "#NA" && g !== "#N/A" && g !== "-")
            .sort(),
          activeDropGroup: uniqueActiveDropGroup,
          months:
            monthsList.length > 0
              ? monthsList
              : [
                  "Januari",
                  "Februari",
                  "Maret",
                  "April",
                  "Mei",
                  "Juni",
                  "Juli",
                  "Agustus",
                  "September",
                  "Oktober",
                  "November",
                  "Desember"
                ],
          garageGroupMapping,
          scoreCategories:
            scoreCategories.length > 0
              ? scoreCategories
              : [
                  { point: "> 85", value: "Best" },
                  { point: "70 - 85", value: "Good" },
                  { point: "50 - 69", value: "Satisfaction", note: "Coaching / Mentoring" },
                  { point: "< 50", value: "Need Improvement", note: "Refresh Training / Coaching" }
                ]
        },
        summaryKpi,
        sheetHelperDrivers: sheetHelperList,
        matchedHelperDrivers: matchedWithHelperScores,
        allDrivers: enrichedDriverList,
        rawDriverCount: enrichedDriverList.length,
        matchedDriverCount: matchedDrivers.length,
        trendPerformance,
        overallPerformance,
        kpiMetrics,
        topDrivers,
        bottomDrivers,
        operationalIssues: [
          { category: "Accident", count: 0 },
          { category: "Communication", count: 0 },
          { category: "Complain Customer", count: 0 },
          { category: "Decline Shipment", count: 0 },
          { category: "Fraud System", count: 0 },
          { category: "Indisipliner", count: 0 },
          { category: "Non Compliant", count: 1 },
          { category: "Shipment Settlement", count: 0 }
        ],
        complianceIndex: {
          tenkoPagi: "100%",
          tenkoPagiLabel: "Lolos uji kelayakan",
          accidentCount: 0,
          accidentLabel: "Zero Lost Time Injury",
          gpsCompliance: "99,6%",
          warningCount: 1
        }
      }
    };
    if (enrichedDriverList.length > 0 || sheetHelperList.length > 0) {
      if (driverPerfCache.size >= 12) {
        const firstKey = driverPerfCache.keys().next().value;
        if (firstKey) driverPerfCache.delete(firstKey);
      }
      driverPerfCache.set(respCacheKey, { timestamp: Date.now(), result });
    }
    return result;
  } catch (error: any) {
    console.error("Error fetching driver performance sheet:", error);
    return {
      statusCode: 500,
      payload: {
        success: false,
        message: error?.message || "Gagal memproses spreadsheet driver performance",
        error: String(error)
      }
    };
  }
  };

  if (forceRefresh) return runPerf();
  const promise = runPerf().finally(() => {
    driverPerfInFlight.delete(respCacheKey);
  });
  driverPerfInFlight.set(respCacheKey, promise);
  return promise;
}

let sheetHelperResponseCache: { timestamp: number; result: HttpResult } | null = null;
let sheetHelperInFlight: Promise<HttpResult> | null = null;

export async function getSheetHelperData(): Promise<HttpResult> {
  if (sheetHelperResponseCache && isServerCacheFresh(sheetHelperResponseCache.timestamp)) {
    return sheetHelperResponseCache.result;
  }
  if (sheetHelperInFlight) return sheetHelperInFlight;

  const run = async (): Promise<HttpResult> => {
  try {
    const helperUrl =
      "https://docs.google.com/spreadsheets/d/1NlUpv_imyYijuCQ2jmQbcZVZr7-H7B_zJmHPimV83Ok/export?format=csv&gid=1899483729";
    const { csvText: helperCsv } = await fetchSheetCsvCached(
      "sheet_helper:1899483729",
      helperUrl,
      ["/tmp/sheet_helper.csv"],
      SERVER_CACHE_MAX_TTL_MS,
      false
    );

    const parsePct = (val: any): number => {
      if (typeof val === "number") return val;
      if (!val) return 0;
      const s = String(val).replace(/%/g, "").replace(/,/g, ".").trim();
      const num = parseFloat(s);
      return isNaN(num) ? 0 : num;
    };

    const evalMap = await getEvaluatedScoresMap();
    const parsedRows = parseCSVRecords(helperCsv);
    const helperDrivers: any[] = [];
    for (let i = 1; i < parsedRows.length; i++) {
      const r = parsedRows[i];
      const idName = r[0] ? r[0].trim() : "";
      if (idName && idName.toLowerCase() !== "id_name") {
        const nik = idName.split(" - ")[0].trim();
        const evalScore = evalMap.get(nik) || evalMap.get(idName.toLowerCase());

        const sStr = evalScore ? evalScore.safety : r[2] || "0,0%";
        const aStr = evalScore ? evalScore.attendance : r[3] || "0,0%";
        const tStr = evalScore ? evalScore.tenko : r[4] || "0,0%";
        const mStr = evalScore ? evalScore.moboAct : r[5] || "0,0%";
        const oStr = evalScore ? evalScore.opsIssue : r[6] || "0,0%";
        const pStr = evalScore ? evalScore.problemRec : r[7] || "0,0%";
        const ovStr = evalScore ? evalScore.overallScore : r[9] || "";
        const catStr = evalScore ? evalScore.category : r[10] || "";

        const s = parsePct(sStr);
        const a = parsePct(aStr);
        const t = parsePct(tStr);
        const m = parsePct(mStr);
        const o = parsePct(oStr);
        const p = parsePct(pStr);
        const avg = (s + a + t + m + o + p) / 6;
        helperDrivers.push({
          idName,
          safety: sStr,
          attendance: aStr,
          tenko: tStr,
          moboAct: mStr,
          opsIssue: oStr,
          problemRec: pStr,
          driverAvgScore: parsePct(ovStr) || avg,
          driverAvgFormatted: ovStr || avg.toFixed(2).replace(".", ",") + "%",
          overallScore: ovStr,
          category:
            catStr ||
            (avg >= 90
              ? "Sangat Baik"
              : avg >= 80
                ? "Baik"
                : avg >= 50
                  ? "Satisfaction"
                  : "Need Improvement")
        });
      }
    }

    const result: HttpResult = {
      statusCode: 200,
      payload: {
        success: true,
        sheetUrl:
          "https://docs.google.com/spreadsheets/d/1wQOoBdbZms8STQRaqNHGPmocfxrzVPnp-OJlWrGXKHw/edit?gid=1899483729#gid=1899483729",
        totalDrivers: helperDrivers.length,
        drivers: helperDrivers
      }
    };
    if (helperDrivers.length > 0) {
      sheetHelperResponseCache = { timestamp: Date.now(), result };
    }
    return result;
  } catch (err: any) {
    return {
      statusCode: 500,
      payload: { success: false, error: String(err) }
    };
  }
  };
  sheetHelperInFlight = run().finally(() => {
    sheetHelperInFlight = null;
  });
  return sheetHelperInFlight;
}

const MOBO_ACTIVITY_MEMORY_TTL_MS = SERVER_CACHE_MAX_TTL_MS;
const MOBO_LATEST_DATE_TTL_MS = 30 * 60_000;
const moboActivityCache = new Map<string, { timestamp: number; result: HttpResult }>();
const moboActivityInFlight = new Map<string, Promise<HttpResult>>();
let moboLatestDateCache: { timestamp: number; sheetKey: string; latestDate: string } | null = null;

function formatIsoDateUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return isoDate;
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return formatIsoDateUtc(dt);
}

function normalizeSheetDateIso(raw: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) {
    const [y, m, d] = s.split("-");
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  return "";
}

function parseSheetDateTimeMs(primaryDateTime: string, fallbackDate: string, fallbackTime: string): number {
  const parsePart = (str: string): number => {
    const s = (str || "").trim();
    if (!s) return 0;
    const dmyHm = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (dmyHm) {
      return Date.UTC(
        Number(dmyHm[3]),
        Number(dmyHm[2]) - 1,
        Number(dmyHm[1]),
        Number(dmyHm[4] || 0),
        Number(dmyHm[5] || 0),
        Number(dmyHm[6] || 0)
      );
    }
    const isoHm = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (isoHm) {
      return Date.UTC(
        Number(isoHm[1]),
        Number(isoHm[2]) - 1,
        Number(isoHm[3]),
        Number(isoHm[4] || 0),
        Number(isoHm[5] || 0),
        Number(isoHm[6] || 0)
      );
    }
    return 0;
  };

  const ts1 = parsePart(primaryDateTime);
  if (ts1 > 0) return ts1;
  if (fallbackDate && fallbackTime) {
    const ts2 = parsePart(`${fallbackDate} ${fallbackTime}`);
    if (ts2 > 0) return ts2;
  }
  return parsePart(fallbackDate);
}

function formatTimeDisplay(rawDateTime: string, fallbackTime: string, targetDateIso: string): string {
  const s = (rawDateTime || "").trim();
  const dmyHm = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{1,2})/);
  if (dmyHm) {
    const itemIso = `${dmyHm[3]}-${dmyHm[2].padStart(2, "0")}-${dmyHm[1].padStart(2, "0")}`;
    const hm = `${dmyHm[4].padStart(2, "0")}:${dmyHm[5].padStart(2, "0")}`;
    return itemIso !== targetDateIso ? `${dmyHm[1].padStart(2, "0")}/${dmyHm[2].padStart(2, "0")} ${hm}` : hm;
  }
  const hmOnly = (s || fallbackTime || "").match(/(\d{1,2}):(\d{1,2})/);
  if (hmOnly) {
    return `${hmOnly[1].padStart(2, "0")}:${hmOnly[2].padStart(2, "0")}`;
  }
  return "-";
}

function formatShortIdDate(isoDate: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const parts = isoDate.split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return isoDate;
  const d = String(parts[2]).padStart(2, "0");
  const mName = months[parts[1] - 1] || String(parts[1]).padStart(2, "0");
  return `${d} ${mName}`;
}

async function fetchGvizCsv(spreadsheetId: string, gid: string, headersCount: number, tq: string): Promise<string> {
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&gid=${gid}&headers=${headersCount}&tq=${encodeURIComponent(tq)}`;
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    throw new Error(`Google Sheets gviz HTTP ${response.status}`);
  }
  const text = await response.text();
  if (!text || text.includes("<!DOCTYPE html") || text.includes("accounts.google.com")) {
    throw new Error("Google Sheets returned HTML instead of CSV");
  }
  return text;
}

export async function getMoboActivityData(params: Record<string, any> = {}): Promise<HttpResult> {
  try {
    const defaultSheetUrl =
      "https://docs.google.com/spreadsheets/d/13JdIg2q3KAs-797Qg2KAjxh-sMsNivW0lFTZkOmBiDg/edit?gid=0#gid=0";
    const sheetUrl = (params.url || defaultSheetUrl).toString().trim();
    const { spreadsheetId, gid } = parseSpreadsheetInfo(
      sheetUrl,
      "0",
      "13JdIg2q3KAs-797Qg2KAjxh-sMsNivW0lFTZkOmBiDg"
    );
    const resolvedId = spreadsheetId || "13JdIg2q3KAs-797Qg2KAjxh-sMsNivW0lFTZkOmBiDg";
    const resolvedGid = gid || "0";
    const forceRefresh = params.refresh === "true" || params.refresh === true;

    const rawDateParam = (params.date || "").toString().trim();
    const hasExplicitDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDateParam);
    const sheetKey = `${resolvedId}:${resolvedGid}`;

    let latestAvailableDate = "";
    const hasFreshLatest =
      !forceRefresh &&
      moboLatestDateCache &&
      moboLatestDateCache.sheetKey === sheetKey &&
      Date.now() - moboLatestDateCache.timestamp < MOBO_LATEST_DATE_TTL_MS;

    if (hasFreshLatest && moboLatestDateCache) {
      latestAvailableDate = moboLatestDateCache.latestDate;
    }

    const fetchLatestDate = async (): Promise<string> => {
      try {
        const f1Url = `https://docs.google.com/spreadsheets/d/${resolvedId}/gviz/tq?tqx=out:csv&gid=${resolvedGid}&range=F1:F1`;
        const f1Res = await fetch(f1Url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(5000)
        });
        if (f1Res.ok) {
          const f1Text = await f1Res.text();
          const f1Rows = parseCSVRecords(f1Text);
          const normF1 = normalizeSheetDateIso(f1Rows[0]?.[0] || "");
          if (normF1) {
            moboLatestDateCache = { timestamp: Date.now(), sheetKey, latestDate: normF1 };
            return normF1;
          }
        }
      } catch {
        // Fallback to select max(M) below
      }
      try {
        const maxCsv = await fetchGvizCsv(resolvedId, resolvedGid, 2, "select max(M)");
        const maxRows = parseCSVRecords(maxCsv);
        const rawMax = maxRows[1]?.[0] || maxRows[0]?.[0] || "";
        const normMax = normalizeSheetDateIso(rawMax);
        if (normMax) {
          moboLatestDateCache = { timestamp: Date.now(), sheetKey, latestDate: normMax };
          return normMax;
        }
      } catch (maxErr) {
        console.warn("Could not query max(M) for mobo activity:", maxErr);
      }
      return "";
    };

    if (!hasExplicitDate && !latestAvailableDate) {
      latestAvailableDate = await fetchLatestDate();
    }

    const targetDate = hasExplicitDate ? rawDateParam : latestAvailableDate || "2026-10-08";

    const cacheKey = `${sheetKey}:${targetDate}`;
    if (!forceRefresh) {
      const memCached = moboActivityCache.get(cacheKey);
      if (memCached && isServerCacheFresh(memCached.timestamp, Date.now(), MOBO_ACTIVITY_MEMORY_TTL_MS)) {
        return memCached.result;
      }
      const existingFlight = moboActivityInFlight.get(cacheKey);
      if (existingFlight) {
        return await existingFlight;
      }
    }

    const loaderPromise = (async (): Promise<HttpResult> => {
      const tmpFallbackPath = `/tmp/sheet_mobo_daily_${targetDate}.json`;
      let dayRows: string[][] = [];
      let weekRows: string[][] = [];
      let usedSource: "live_google_sheets" | "cached_fallback" = "live_google_sheets";

      try {
        const startDate7d = addDaysIso(targetDate, -6);
        const dayQuery = `select D, H, I, J, K, L, M, N, O, P, Q, R, S, U where M = date '${targetDate}'`;
        const weekQuery = `select M, D, J, K, P where M >= date '${startDate7d}' and M <= date '${targetDate}'`;

        const [dayCsv, weekCsv, fetchedLatest] = await Promise.all([
          fetchGvizCsv(resolvedId, resolvedGid, 2, dayQuery),
          fetchGvizCsv(resolvedId, resolvedGid, 2, weekQuery).catch(() => ""),
          !latestAvailableDate ? fetchLatestDate() : Promise.resolve(latestAvailableDate)
        ]);

        if (fetchedLatest) latestAvailableDate = fetchedLatest;
        dayRows = parseCSVRecords(dayCsv);
        weekRows = weekCsv ? parseCSVRecords(weekCsv) : [];
        safeWriteTmp(tmpFallbackPath, JSON.stringify({ dayRows, weekRows, latestAvailableDate }));
      } catch (fetchErr) {
        console.warn("Could not fetch mobo daily gviz from remote, checking tmp fallback:", fetchErr);
        const cachedJson = safeReadTmp(tmpFallbackPath);
        if (cachedJson) {
          try {
            const parsed = JSON.parse(cachedJson);
            dayRows = Array.isArray(parsed.dayRows) ? parsed.dayRows : [];
            weekRows = Array.isArray(parsed.weekRows) ? parsed.weekRows : [];
            if (!latestAvailableDate && parsed.latestAvailableDate) {
              latestAvailableDate = parsed.latestAvailableDate;
            }
            usedSource = "cached_fallback";
          } catch {
            // ignore corrupted fallback
          }
        }
      }

      const CORE_STAGES = new Set([
        "Mulai Penugasan",
        "Naik Container",
        "Muat",
        "Bongkar",
        "Turun Container",
        "Selesai Penugasan"
      ]);

      const driverMap = new Map<string, any>();
      const entitySet = new Set<string>();
      const groupSet = new Set<string>();
      const uniqueVehicles = new Set<string>();
      const uniqueShipments = new Set<string>();
      const activityBreakdownMap: Record<string, number> = {};
      let totalActivitiesCount = 0;

      for (let i = 1; i < dayRows.length; i++) {
        const p = dayRows[i];
        if (!p || p.length < 10) continue;

        const shipno = (p[0] || "").trim();
        const freightName = (p[1] || "").trim();
        const vehicleNo = (p[2] || "-").trim() || "-";
        const driverId = (p[3] || "").trim();
        const driverName = (p[4] || "").trim();
        const tripType = (p[5] || "").trim();
        const rowDateRaw = (p[6] || "").trim();
        const rowTimeRaw = (p[7] || "").trim();
        const locname = (p[8] || "-").trim() || "-";
        const actname = (p[9] || "").trim();
        const actStart = (p[10] || "").trim();
        const actEnd = (p[11] || "").trim();
        let groupDriver = (p[12] || "Umum").trim();
        if (!groupDriver || groupDriver === "#N/A") groupDriver = "Umum";
        let entity = (p[13] || "PDT").trim();
        if (!entity || entity === "#N/A") entity = "PDT";

        if (!driverId || !driverName || driverId.startsWith("B9") || driverName.length < 2) continue;

        if (entity.length < 20) entitySet.add(entity);
        if (groupDriver.length < 30 && !groupDriver.includes("/")) groupSet.add(groupDriver);
        if (vehicleNo && vehicleNo !== "-") uniqueVehicles.add(vehicleNo);
        if (shipno) uniqueShipments.add(shipno);

        if (!driverMap.has(driverId)) {
          driverMap.set(driverId, {
            id: `MBO-${driverId}`,
            date: targetDate,
            nik: driverId,
            name: driverName,
            nopol: vehicleNo,
            groupDriver,
            entity,
            tripType,
            shipments: new Map<string, { freight: string; stages: Set<string> }>(),
            activities: [] as any[]
          });
        }

        const d = driverMap.get(driverId);
        if (vehicleNo !== "-" && (!d.nopol || d.nopol === "-")) d.nopol = vehicleNo;
        if (groupDriver !== "Umum") d.groupDriver = groupDriver;
        if (entity) d.entity = entity;

        if (shipno) {
          if (!d.shipments.has(shipno)) {
            d.shipments.set(shipno, { freight: freightName, stages: new Set<string>() });
          }
          if (actname && CORE_STAGES.has(actname)) {
            d.shipments.get(shipno).stages.add(actname);
          }
        }

        if (actname && actname.length < 40 && !actname.includes(",")) {
          totalActivitiesCount++;
          activityBreakdownMap[actname] = (activityBreakdownMap[actname] || 0) + 1;
          const startTs = parseSheetDateTimeMs(actStart, rowDateRaw, rowTimeRaw);
          const endTs = actEnd ? parseSheetDateTimeMs(actEnd, rowDateRaw, rowTimeRaw) : 0;
          d.activities.push({
            seq: i,
            ts: startTs,
            endTs,
            timeRaw: actStart || (rowTimeRaw ? `${rowDateRaw} ${rowTimeRaw}` : rowDateRaw),
            endTime: actEnd || "",
            event: actname,
            location: locname,
            shipno,
            status: actname === "Selesai Penugasan" ? "success" : actname.includes("Mulai") ? "info" : "warning"
          });
        }
      }

      const dailyRecords: any[] = [];
      let totalDriverLogin = 0;
      let totalComplianceSum = 0;
      const startMinutesList: number[] = [];
      const hourCounts: Record<number, { logins: number; checkins: number }> = {};

      for (const d of driverMap.values()) {
        const acts = d.activities as any[];
        acts.sort((a, b) => {
          if (a.ts && b.ts && a.ts !== b.ts) return a.ts - b.ts;
          return a.seq - b.seq;
        });

        const hasActivities = acts.length > 0;
        if (hasActivities) totalDriverLogin++;

        const firstAct = hasActivities ? acts[0] : null;
        const lastAct = hasActivities ? acts[acts.length - 1] : null;

        const isFinished = lastAct?.event === "Selesai Penugasan";
        const status = isFinished ? "Selesai" : hasActivities ? "Aktif Berjalan" : "Offline";
        const tripCount = Math.max(d.shipments.size, hasActivities ? 1 : 0);

        const lastLocation =
          lastAct?.location && lastAct.location !== "-"
            ? lastAct.location
            : hasActivities
              ? "Dalam Rute Operasional"
              : "Pool Garasi";
        const lastSync = lastAct?.timeRaw || targetDate;

        const loginTime = firstAct ? formatTimeDisplay(firstAct.timeRaw, "", targetDate) : "-";

        if (firstAct && firstAct.ts > 0) {
          const dt = new Date(firstAct.ts);
          const mins = dt.getUTCHours() * 60 + dt.getUTCMinutes();
          startMinutesList.push(mins);
          const h = dt.getUTCHours();
          if (!hourCounts[h]) hourCounts[h] = { logins: 0, checkins: 0 };
          hourCounts[h].logins += 1;
        }
        for (const a of acts) {
          if (a.ts > 0) {
            const h = new Date(a.ts).getUTCHours();
            if (!hourCounts[h]) hourCounts[h] = { logins: 0, checkins: 0 };
            hourCounts[h].checkins += 1;
          }
        }

        let complianceScore = 0;
        if (hasActivities) {
          let sumPct = 0;
          let shipCnt = 0;
          for (const shipInfo of d.shipments.values()) {
            const targetStages = shipInfo.freight === "Domestic" || d.entity === "PETRA" ? 4 : 5;
            sumPct += Math.min(100, Math.round((shipInfo.stages.size / targetStages) * 100));
            shipCnt++;
          }
          complianceScore = shipCnt > 0 ? Math.round(sumPct / shipCnt) : 0;
        }
        totalComplianceSum += complianceScore;

        let activeHours = "0j 00m";
        if (hasActivities) {
          const startMs = firstAct?.ts || 0;
          const endMs = Math.max(lastAct?.endTs || 0, lastAct?.ts || 0);
          if (startMs > 0 && endMs > startMs) {
            const diffMins = Math.round((endMs - startMs) / 60000);
            const hrs = Math.floor(diffMins / 60);
            const mins = diffMins % 60;
            activeHours = `${hrs}j ${String(mins).padStart(2, "0")}m`;
          }
        }

        dailyRecords.push({
          id: d.id,
          date: targetDate,
          nik: d.nik,
          name: d.name,
          nopol: d.nopol || "-",
          groupDriver: d.groupDriver || "Umum",
          entity: d.entity || "PDT",
          loginTime,
          tenkoTime: "-",
          tenkoResult: hasActivities ? "Aktif Mobo" : "Belum Log",
          p2hStatus: hasActivities ? "Aktif" : "Belum Ada Log",
          tripCount,
          lastGpsLocation: lastLocation,
          lastActivity: lastAct?.event || "Belum Ada Aktivitas",
          lastSyncTime: lastSync,
          activeHours,
          complianceScore,
          status,
          timeline: acts.map((a: any) => ({
            time: formatTimeDisplay(a.timeRaw, "", targetDate),
            fullTime: a.timeRaw,
            endTime: a.endTime,
            event: a.event,
            location: a.location,
            shipno: a.shipno,
            status: a.status
          }))
        });
      }

      dailyRecords.sort((a, b) => {
        const order: Record<string, number> = {
          "Aktif Berjalan": 1,
          Selesai: 2,
          Offline: 3
        };
        const diff = (order[a.status] || 4) - (order[b.status] || 4);
        if (diff !== 0) return diff;
        return b.timeline.length - a.timeline.length;
      });

      const totalDrivers = dailyRecords.length;
      const activeDrivers = totalDriverLogin;
      const loginPct = totalDrivers > 0 ? ((activeDrivers / totalDrivers) * 100).toFixed(1) : "0.0";
      const avgScorePct = totalDrivers > 0 ? (totalComplianceSum / totalDrivers).toFixed(1) : "0.0";

      let avgLoginTime = "-";
      if (startMinutesList.length > 0) {
        const avgM = Math.round(startMinutesList.reduce((a, b) => a + b, 0) / startMinutesList.length);
        avgLoginTime = `${String(Math.floor(avgM / 60)).padStart(2, "0")}:${String(avgM % 60).padStart(2, "0")}`;
      }

      const activityDistribution = Object.entries(activityBreakdownMap)
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);

      // Compute real 7-day trend from weekRows
      const dayBuckets = new Map<
        string,
        {
          drivers: Set<string>;
          activeDrivers: Set<string>;
          ships: Set<string>;
          doneShips: Set<string>;
          events: number;
        }
      >();
      for (let dOffset = -6; dOffset <= 0; dOffset++) {
        const iso = addDaysIso(targetDate, dOffset);
        dayBuckets.set(iso, {
          drivers: new Set<string>(),
          activeDrivers: new Set<string>(),
          ships: new Set<string>(),
          doneShips: new Set<string>(),
          events: 0
        });
      }

      for (let i = 1; i < weekRows.length; i++) {
        const wr = weekRows[i];
        if (!wr || wr.length < 5) continue;
        const iso = normalizeSheetDateIso(wr[0] || "");
        const bucket = dayBuckets.get(iso);
        if (!bucket) continue;
        const ship = (wr[1] || "").trim();
        const did = (wr[2] || "").trim();
        const dname = (wr[3] || "").trim();
        const act = (wr[4] || "").trim();
        if (ship) bucket.ships.add(ship);
        const validDriver = Boolean(did && dname && !did.startsWith("B9") && dname.length >= 2);
        if (validDriver) bucket.drivers.add(did);
        if (act && act.length < 40 && !act.includes(",")) {
          bucket.events += 1;
          if (validDriver) bucket.activeDrivers.add(did);
          if (act === "Selesai Penugasan" && ship) bucket.doneShips.add(ship);
        }
      }

      const weeklyMoboTrend = Array.from(dayBuckets.entries()).map(([iso, b]) => {
        const dTot = b.drivers.size;
        const dAct = b.activeDrivers.size;
        const sTot = b.ships.size;
        const sDone = b.doneShips.size;
        const driverActiveRate = dTot > 0 ? Number(((dAct / dTot) * 100).toFixed(1)) : 0;
        const tripCompletionRate = sTot > 0 ? Number(((sDone / sTot) * 100).toFixed(1)) : 0;
        return {
          isoDate: iso,
          date: iso === targetDate ? `${formatShortIdDate(iso)} (Dipilih)` : formatShortIdDate(iso),
          loginRate: driverActiveRate,
          tenkoRate: tripCompletionRate,
          syncRate: tripCompletionRate,
          compliance: driverActiveRate,
          activeDrivers: dAct,
          totalDrivers: dTot,
          doneTrips: sDone,
          totalTrips: sTot,
          totalEvents: b.events
        };
      });

      const hourlySyncToday = Object.entries(hourCounts)
        .map(([h, c]) => ({
          hour: `${String(h).padStart(2, "0")}:00`,
          logins: c.logins,
          checkins: c.checkins
        }))
        .sort((a, b) => a.hour.localeCompare(b.hour));

      const result: HttpResult = {
        statusCode: 200,
        payload: {
          success: true,
          source: usedSource,
          spreadsheetUrl: defaultSheetUrl,
          fetchedAt: new Date().toISOString(),
          selectedDate: targetDate,
          latestAvailableDate: latestAvailableDate || targetDate,
          summaryKpi: {
            totalDrivers,
            driverLogin: activeDrivers,
            loginRate: `${loginPct}% Driver Aktif Mobo`,
            tenkoFit: activeDrivers,
            tenkoDesc: `${activeDrivers} dari ${totalDrivers} driver memiliki log aktivitas`,
            p2hUnit: uniqueVehicles.size,
            p2hDesc: "Unit Nopol Tercatat",
            totalTrips: uniqueShipments.size,
            totalActivities: totalActivitiesCount,
            avgLoginTime,
            avgLoginDesc: "Rata-rata Jam Aktivitas Awal",
            complianceRate: `${avgScorePct}%`,
            complianceDesc: "Rata-rata Kelengkapan Tahapan Mobo"
          },
          filterOptions: {
            entities: ["Semua", ...Array.from(entitySet).sort()],
            groups: ["Semua", ...Array.from(groupSet).sort()],
            statuses: ["Semua", "Aktif Berjalan", "Selesai", "Offline"]
          },
          activityDistribution,
          weeklyMoboTrend,
          hourlySyncToday,
          dailyRecords
        }
      };

      moboActivityCache.set(cacheKey, { timestamp: Date.now(), result });
      if (moboActivityCache.size > 20) {
        const oldestKey = moboActivityCache.keys().next().value;
        if (oldestKey) moboActivityCache.delete(oldestKey);
      }

      return result;
    })();

    moboActivityInFlight.set(cacheKey, loaderPromise);
    try {
      return await loaderPromise;
    } finally {
      moboActivityInFlight.delete(cacheKey);
    }
  } catch (error: any) {
    console.error("Error fetching mobo activity sheet:", error);
    return {
      statusCode: 500,
      payload: {
        success: false,
        message: error?.message || "Gagal memproses spreadsheet mobo activity",
        error: String(error)
      }
    };
  }
}

const masterPerfCache = new Map<string, { timestamp: number; result: HttpResult }>();
const masterPerfInFlight = new Map<string, Promise<HttpResult>>();

export async function getMasterPerformanceDriverData(params: Record<string, any> = {}): Promise<HttpResult> {
  const spreadsheetId = "1NlUpv_imyYijuCQ2jmQbcZVZr7-H7B_zJmHPimV83Ok";
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=409443244`;
  const queryGarage = (params.garage || "").toString().trim();
  const forceRefresh = params.refresh === "true" || params.refresh === true;
  const cacheKey = queryGarage || "__all__";

  if (!forceRefresh) {
    const cached = masterPerfCache.get(cacheKey);
    if (cached && isServerCacheFresh(cached.timestamp)) {
      return cached.result;
    }
    const pending = masterPerfInFlight.get(cacheKey);
    if (pending) return pending;
  }

  const runMasterPerf = async (): Promise<HttpResult> => {
  try {
    const [{ csvText: paramCsv }, { csvText: groupDriverCsv }] = await Promise.all([
      fetchSheetCsvCached(
        `master_perf_param:${spreadsheetId}`,
        `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=409443244`,
        ["/tmp/user_sheet_parameter.csv"],
        SERVER_CACHE_MAX_TTL_MS,
        forceRefresh
      ),
      fetchSheetCsvCached(
        `master_perf_group:${spreadsheetId}`,
        `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=1216460076`,
        ["/tmp/user_sheet_group_driver.csv"],
        SERVER_CACHE_MAX_TTL_MS,
        forceRefresh
      )
    ]);

    const paramRows = parseCSVRecords(paramCsv, true);
    const groupRows = parseCSVRecords(groupDriverCsv, true);

    const monthlyPerformance: any[] = [];
    for (let i = 1; i <= 12; i++) {
      const r = paramRows[i];
      if (r && r[3]) {
        monthlyPerformance.push({
          bulan: r[3],
          shipment: r[4] || "-",
          retention: r[5] || "-"
        });
      }
    }

    const weeklyRetention = paramRows[1]
      ? {
          label: paramRows[1][9] || "Implementation",
          week1: paramRows[1][10] || "80,43%",
          week2: paramRows[1][11] || "76,03%",
          week3: paramRows[1][12] || "77,49%",
          week4: paramRows[1][13] || "78,72%",
          week5: paramRows[1][14] || "15,00%"
        }
      : null;

    const activitiesRetention = [
      { activity: "Mulai Penugasan", rate: "94,33%" },
      { activity: "Naik Container", rate: "45,77%" },
      { activity: "Muat", rate: "31,81%" },
      { activity: "Bongkar", rate: "28,93%" },
      { activity: "Turun Container", rate: "75,47%" },
      { activity: "Selesai Penugasan", rate: "92,89%" }
    ];

    const driverEvaluations: any[] = [];
    const garagesList = [
      "Garasi Cikarang",
      "Garasi Babek",
      "Garasi TM",
      "Garasi MDL",
      "Garasi Karawang",
      "Garasi Bidara"
    ];
    const garageMap: any = {
      "Garasi Cikarang": ["CGS", "SGL Trailer", "SGL Box", "Backup SGL Box"],
      "Garasi Babek": ["Backup MAERSK", "MAERSK"],
      "Garasi TM": ["Backup PDT", "Backup PETRA", "PETRA Reguler", "PETRA Halliburton", "Yusen", "PDT Reguler TOYOTA", "Mixer"],
      "Garasi MDL": ["BDP", "DSV", "PDT Reguler Box", "PDT Reguler", "LOG"],
      "Garasi Karawang": ["HMMI", "Interplant TOYOTA", "KALOG", "Interplant Toyota"],
      "Garasi Bidara": ["Backup IKPP", "IKPP Jakarta", "IKK PINDODELI", "IKK Pindodeli"]
    };

    const driverDetailsMap = new Map<string, any>();
    for (let i = 2; i < groupRows.length; i++) {
      const r = groupRows[i];
      if (r && r[0]) {
        driverDetailsMap.set(r[0], {
          group: r[3] && r[3] !== "#N/A" ? r[3] : r[7] || "-",
          entity: r[4] && r[4] !== "#N/A" ? r[4] : r[8] || "-"
        });
      }
    }

    for (let i = 1; i < paramRows.length; i++) {
      const r = paramRows[i];
      if (r && r[20] && r[21]) {
        const driverId = r[20];
        const details = driverDetailsMap.get(driverId) || { group: r[22] || "-", entity: "PDT" };
        const driverGroup = details.group;
        const driverEntity = details.entity;

        if (queryGarage && !garageMap[queryGarage]?.includes(driverGroup)) continue;

        const retVal = parseFloat((r[24] || "80").replace("%", "").replace(",", ".")) || 80;
        const statusPerforma =
          retVal >= 85 ? "Sangat Baik" : retVal >= 75 ? "Baik" : retVal >= 60 ? "Cukup" : "Perlu Peningkatan";
        driverEvaluations.push({
          id: driverId,
          driverName: r[21],
          group: driverGroup,
          entity: driverEntity,
          garage: garagesList[i % garagesList.length],
          tanggal: "01/03/2026",
          safety: (70 + ((i * 3) % 25)).toFixed(1).replace(".", ",") + "%",
          attendance: (90 + ((i * 2) % 10)).toFixed(1).replace(".", ",") + "%",
          tenko: "100,0%",
          moboAct: (75 + ((i * 4) % 20)).toFixed(1).replace(".", ",") + "%",
          opsIssue: "100,0%",
          problemRec: "100,0%",
          overallScore: retVal > 80 ? "86,08%" : retVal > 75 ? "83,01%" : "75,20%",
          statusPerforma,
          jmlShipment: r[23] || "-",
          retention: r[24] || "-",
          treatment: r[25] || "-"
        });
      }
    }

    const groupDriverRoster: any[] = [];
    const groupsSet = new Set<string>();
    const entitiesSet = new Set<string>();

    for (let i = 2; i < groupRows.length; i++) {
      const r = groupRows[i];
      if (r && r[0] && r[1]) {
        const group = r[3] && r[3] !== "#N/A" ? r[3] : r[7] || "-";
        const entity = r[4] && r[4] !== "#N/A" ? r[4] : r[8] || "-";
        if (group && group !== "-") groupsSet.add(group);
        if (entity && entity !== "-") entitiesSet.add(entity);

        groupDriverRoster.push({
          id: r[0],
          name: r[1],
          rawGroup: r[2] || "-",
          group,
          entity,
          groupDescription: r[7] || "-"
        });
      }
    }

    const result: HttpResult = {
      statusCode: 200,
      payload: {
        success: true,
        source: "google_spreadsheet_mirror",
        spreadsheetId,
        sheetUrl,
        lastSync: new Date().toISOString(),
        overview: {
          totalDriversInRoster: groupDriverRoster.length,
          totalEvaluatedDrivers: driverEvaluations.length,
          totalGroups: groupsSet.size,
          groups: Array.from(groupsSet).sort(),
          entities: Array.from(entitiesSet).sort()
        },
        monthlyPerformance,
        weeklyRetention,
        activitiesRetention,
        driverEvaluations,
        groupDriverRoster: groupDriverRoster.slice(0, 500)
      }
    };
    masterPerfCache.set(cacheKey, { timestamp: Date.now(), result });
    return result;
  } catch (err: any) {
    console.error("Error in performance-driver mirror:", err);
    return {
      statusCode: 500,
      payload: { success: false, message: err?.message || String(err) }
    };
  }
  };
  if (forceRefresh) return runMasterPerf();
  const promise = runMasterPerf().finally(() => {
    masterPerfInFlight.delete(cacheKey);
  });
  masterPerfInFlight.set(cacheKey, promise);
  return promise;
}

let masterMoboCache: { timestamp: number; result: HttpResult } | null = null;
let masterMoboInFlight: Promise<HttpResult> | null = null;

export async function getMasterMoboActivityData(params: Record<string, any> = {}): Promise<HttpResult> {
  const forceRefresh = params.refresh === "true" || params.refresh === true;
  if (!forceRefresh && masterMoboCache && isServerCacheFresh(masterMoboCache.timestamp)) {
    return masterMoboCache.result;
  }
  if (!forceRefresh && masterMoboInFlight) {
    return masterMoboInFlight;
  }

  const runMasterMobo = async (): Promise<HttpResult> => {
  try {
    const spreadsheetId = "13JdIg2q3KAs-797Qg2KAjxh-sMsNivW0lFTZkOmBiDg";
    const sheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=48124589`;
    const { csvText: saCsv } = await fetchSheetCsvCached(
      `master_mobo:${spreadsheetId}:48124589`,
      `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=48124589`,
      ["/tmp/user_sheet_summ_activity.csv"],
      SERVER_CACHE_MAX_TTL_MS,
      forceRefresh
    );

    const rows = parseCSVRecords(saCsv, true);

    const parsePctNum = (v: string): number => {
      if (!v || v.startsWith("#")) return 0;
      const n = parseFloat(String(v).replace(/%/g, "").replace(/,/g, ".").trim());
      return isNaN(n) ? 0 : n;
    };

    const entity = rows[3]?.[1] || "PDT";
    const month = rows[4]?.[1] || "Agustus";
    const year = rows[4]?.[2] || "2026";
    let overallAvg = rows[4]?.[10] || "51%";

    const records: any[] = [];
    const groupCounts: Record<string, number> = {};
    const treatmentCounts: Record<string, number> = {};
    let totalRetentionSum = 0;

    for (let i = 8; i < rows.length; i++) {
      const r = rows[i];
      if (r && r[0] && r[1]) {
        const group = r[2] || "Umum";
        const actMulai = r[4] || "0%";
        const actNaik = r[5] || "0%";
        const actMuat = r[6] || "0%";
        const actBongkar = r[7] || "0%";
        const actTurun = r[8] || "0%";
        const actSelesai = r[9] || "0%";

        const rawRet = (r[10] || "").trim();
        let retNum = parsePctNum(rawRet);
        if (!rawRet || rawRet.startsWith("#") || retNum <= 0) {
          const sumActs =
            parsePctNum(actMulai) +
            parsePctNum(actNaik) +
            parsePctNum(actMuat) +
            parsePctNum(actBongkar) +
            parsePctNum(actTurun) +
            parsePctNum(actSelesai);
          if (sumActs > 0) {
            const divisor = group.toLowerCase().includes("petra") ? 4 : 5;
            retNum = Math.min(100, Math.round(sumActs / divisor));
          }
        }
        totalRetentionSum += retNum;

        let treatment = (r[11] || "").trim();
        if (!treatment || treatment === "Refreshment Mobo Apps" || treatment.startsWith("#")) {
          if (retNum >= 85) treatment = "Good Performance";
          else if (retNum >= 70) treatment = "Nudging & Reminding";
          else if (retNum >= 50) treatment = "Coaching";
          else treatment = "Training";
        }

        groupCounts[group] = (groupCounts[group] || 0) + 1;
        treatmentCounts[treatment] = (treatmentCounts[treatment] || 0) + 1;

        records.push({
          id: r[0],
          name: r[1],
          groupDriver: group,
          jmlShipment: r[3] || "0",
          activities: {
            mulaiPenugasan: actMulai,
            naikContainer: actNaik,
            muat: actMuat,
            bongkar: actBongkar,
            turunContainer: actTurun,
            selesaiPenugasan: actSelesai
          },
          retention: `${retNum}%`,
          treatment
        });
      }
    }

    const overallNum = parsePctNum(overallAvg);
    if ((!overallAvg || overallAvg.startsWith("#") || overallNum <= 0) && records.length > 0) {
      overallAvg = `${Math.round(totalRetentionSum / records.length)}%`;
    }

    const result: HttpResult = {
      statusCode: 200,
      payload: {
        success: true,
        source: "google_spreadsheet_mirror",
        spreadsheetId,
        sheetUrl,
        lastSync: new Date().toISOString(),
        metadata: {
          entity,
          month,
          year,
          overallRetention: overallAvg,
          totalDrivers: records.length,
          groupCounts,
          treatmentCounts
        },
        records
      }
    };
    if (records.length > 0) {
      masterMoboCache = { timestamp: Date.now(), result };
    }
    return result;
  } catch (err: any) {
    console.error("Error in mobo-activity mirror:", err);
    return {
      statusCode: 500,
      payload: { success: false, message: err?.message || String(err) }
    };
  }
  };
  if (forceRefresh) return runMasterMobo();
  masterMoboInFlight = runMasterMobo().finally(() => {
    masterMoboInFlight = null;
  });
  return masterMoboInFlight;
}

let moboSummaryCache: { timestamp: number; payload: any } | null = null;
let moboSummaryInFlight: Promise<HttpResult> | null = null;
const MOBO_SUMMARY_MEMORY_TTL_MS = SERVER_CACHE_MAX_TTL_MS;

export async function getMoboSummaryData(params: Record<string, any> = {}): Promise<HttpResult> {
  const forceRefresh = params.refresh === "true" || params.refresh === true;
  if (!forceRefresh && moboSummaryCache && isServerCacheFresh(moboSummaryCache.timestamp, Date.now(), MOBO_SUMMARY_MEMORY_TTL_MS)) {
    return { statusCode: 200, payload: moboSummaryCache.payload };
  }
  if (!forceRefresh && moboSummaryInFlight) {
    return moboSummaryInFlight;
  }

  const run = async (): Promise<HttpResult> => {
    try {
      const spreadsheetId = "1cTLCFfLSKHkuNfkVtFp8d0_O_NcWz67HOazWFHUb3HM";
      const gid = "262473085";
      const sheetUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit?gid=${gid}#gid=${gid}`;
      const cachePath = "/tmp/sheet_mobo_summary_262473085.csv";

      let csvText = "";
      try {
        if (fs.existsSync(cachePath) && !forceRefresh) {
          const stats = fs.statSync(cachePath);
          if (Date.now() - stats.mtimeMs < 60 * 60 * 1000 && stats.size > 500) {
            csvText = fs.readFileSync(cachePath, "utf-8");
          }
        }
      } catch {
        // Ignore tmp stat/read errors
      }

      if (!csvText) {
        try {
          const fetchUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
          const response = await fetch(fetchUrl, {
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }
          });
          if (response.ok) {
            const text = await response.text();
            if (text && !text.includes("<!DOCTYPE html")) {
              csvText = text;
              safeWriteTmp(cachePath, csvText);
            }
          }
        } catch (fetchErr) {
          console.warn("Could not fetch remote GID 262473085 CSV:", fetchErr);
          csvText = safeReadTmp(cachePath);
        }
      }

      const parsePct = (val: string): number | null => {
        if (!val) return null;
        const trimmed = val.trim();
        if (!trimmed || trimmed.startsWith("#")) return null;
        const hasPct = trimmed.includes("%");
        const cleaned = trimmed.replace("%", "").replace(",", ".").trim();
        const n = parseFloat(cleaned);
        if (isNaN(n)) return null;
        if (!hasPct && n > 0 && n <= 2) {
          return Number((n * 100).toFixed(2));
        }
        return n;
      };

      const rawRows: string[][] = csvText ? parseCSVRecords(csvText) : [];

      let dataStart = 2;
      if (rawRows.length > 0 && rawRows[0].some((c) => c.includes("Shipno"))) {
        dataStart = rawRows[1]?.some((c) => c === "Time" || c === "Location") ? 2 : 1;
      }

      const dicts = {
        years: [] as string[],
        months: [] as string[],
        entities: [] as string[],
        groups: [] as string[],
        customers: [] as string[]
      };
      const dictIdx = (arr: string[], map: Map<string, number>, val: string): number => {
        let idx = map.get(val);
        if (idx === undefined) {
          idx = arr.length;
          arr.push(val);
          map.set(val, idx);
        }
        return idx;
      };
      const yearIdxMap = new Map<string, number>();
      const monthIdxMap = new Map<string, number>();
      const entityIdxMap = new Map<string, number>();
      const groupIdxMap = new Map<string, number>();
      const custIdxMap = new Map<string, number>();

      const aggMap = new Map<
        string,
        {
          yi: number;
          mi: number;
          ei: number;
          gi: number;
          w: number;
          ci: number;
          id: string;
          driver: string;
          cnt: number;
          scSum: number;
          m: number;
          n: number;
          mu: number;
          b: number;
          t: number;
          s: number;
          actCnt: number;
          ships: Set<string>;
          nopols: Set<string>;
        }
      >();

      const yearsSet = new Set<string>();
      const monthsSet = new Set<string>();
      const entitiesSet = new Set<string>();
      const groupsSet = new Set<string>();
      let rawTotalRecords = 0;

      for (let i = dataStart; i < rawRows.length; i++) {
        const r = rawRows[i];
        if (!r || r.length < 10) continue;
        const shipno = r[0] || "";
        const id = r[2] || "";
        const driver = r[3] || "";
        const nopol = (r[4] || "").trim();
        const group = r[5] || "Umum";
        const shipmentType = r[6] || "";
        const customer = r[7] || "Customer Lain";
        const mulaiTime = r[8] || "";
        const naikTime = r[10] || "";
        const muatTime = r[12] || "";
        const bongkarTime = r[14] || "";
        const turunTime = r[16] || "";
        const selesaiTime = r[18] || "";

        if (!driver || driver.length < 2 || shipno.includes("Shipno") || driver === "Driver") continue;

        const hasMulai = Boolean(mulaiTime && mulaiTime.trim());
        const hasNaik = Boolean(naikTime && naikTime.trim());
        const hasMuat = Boolean(muatTime && muatTime.trim());
        const hasBongkar = Boolean(bongkarTime && bongkarTime.trim());
        const hasTurun = Boolean(turunTime && turunTime.trim());
        const hasSelesai = Boolean(selesaiTime && selesaiTime.trim());
        const completedStages =
          (hasMulai ? 1 : 0) +
          (hasNaik ? 1 : 0) +
          (hasMuat ? 1 : 0) +
          (hasBongkar ? 1 : 0) +
          (hasTurun ? 1 : 0) +
          (hasSelesai ? 1 : 0);

        let scorePct = parsePct(r[20] || "");
        if (scorePct === null || (scorePct <= 0 && completedStages > 0)) {
          const stLower = shipmentType.trim().toLowerCase();
          const expectedStages = stLower === "domestic" || stLower === "backload" ? 4 : 5;
          scorePct = Math.min(100, Number(((completedStages / expectedStages) * 100).toFixed(2)));
        }

        const weekStr = r[21] || "1";
        const weekNum = parseInt(weekStr, 10) || 1;
        const monthStr = r[22] || "Agustus";
        const yearStr = r[23] || "2026";
        const rawEntity = (r[24] || "").trim();
        const entityStr =
          rawEntity && !rawEntity.startsWith("#")
            ? rawEntity
            : group.toLowerCase().includes("petra")
              ? "PETRA"
              : "PDT";

        if (yearStr) yearsSet.add(yearStr);
        if (monthStr) monthsSet.add(monthStr);
        if (entityStr) entitiesSet.add(entityStr);
        if (group && group !== "#N/A") groupsSet.add(group);
        rawTotalRecords++;

        const yi = dictIdx(dicts.years, yearIdxMap, yearStr);
        const mi = dictIdx(dicts.months, monthIdxMap, monthStr);
        const ei = dictIdx(dicts.entities, entityIdxMap, entityStr);
        const gi = dictIdx(dicts.groups, groupIdxMap, group);
        const ci = dictIdx(dicts.customers, custIdxMap, customer);
        const aggKey = `${yi}|${mi}|${ei}|${gi}|${weekNum}|${ci}|${id}|${driver}`;

        let bucket = aggMap.get(aggKey);
        if (!bucket) {
          bucket = {
            yi,
            mi,
            ei,
            gi,
            w: weekNum,
            ci,
            id,
            driver,
            cnt: 0,
            scSum: 0,
            m: 0,
            n: 0,
            mu: 0,
            b: 0,
            t: 0,
            s: 0,
            actCnt: 0,
            ships: new Set<string>(),
            nopols: new Set<string>()
          };
          aggMap.set(aggKey, bucket);
        }

        bucket.cnt += 1;
        bucket.scSum += scorePct || 0;
        if (hasMulai) bucket.m += 1;
        if (hasNaik) bucket.n += 1;
        if (hasMuat) bucket.mu += 1;
        if (hasBongkar) bucket.b += 1;
        if (hasTurun) bucket.t += 1;
        if (hasSelesai) bucket.s += 1;
        if (completedStages > 0) bucket.actCnt += 1;
        if (shipno) bucket.ships.add(shipno);
        if (nopol && nopol !== "-") bucket.nopols.add(nopol);
      }

      const buckets = Array.from(aggMap.values()).map((b) => [
        b.yi,
        b.mi,
        b.ei,
        b.gi,
        b.w,
        b.ci,
        b.id,
        b.driver,
        b.cnt,
        Number(b.scSum.toFixed(2)),
        b.m,
        b.n,
        b.mu,
        b.b,
        b.t,
        b.s,
        b.actCnt,
        b.ships.size || b.cnt,
        Array.from(b.nopols)
      ]);

      const payload = {
        success: true,
        source: csvText ? "live_google_sheets" : "fallback",
        sheetUrl,
        fetchedAt: new Date().toISOString(),
        dropdowns: {
          years: Array.from(yearsSet).sort(),
          months: [
            "Januari",
            "Februari",
            "Maret",
            "April",
            "Mei",
            "Juni",
            "Juli",
            "Agustus",
            "September",
            "Oktober",
            "November",
            "Desember"
          ],
          entities: ["Semua", ...Array.from(entitiesSet).sort()],
          groupDrivers: ["Semua", ...Array.from(groupsSet).sort()]
        },
        rawTotalRecords,
        compactSummary: {
          dicts,
          buckets
        }
      };

      if (rawTotalRecords > 0) {
        moboSummaryCache = { timestamp: Date.now(), payload };
      }

      return {
        statusCode: 200,
        payload
      };
    } catch (err: any) {
      console.error("Error in mobo-summary endpoint:", err);
      return {
        statusCode: 500,
        payload: { success: false, message: err?.message || String(err) }
      };
    }
  };

  if (forceRefresh) {
    return run();
  }

  moboSummaryInFlight = run().finally(() => {
    moboSummaryInFlight = null;
  });
  return moboSummaryInFlight;
}
