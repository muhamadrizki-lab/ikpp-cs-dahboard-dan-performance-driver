import crypto from "crypto";

const UPSTREAM_ORIGIN = "https://asset.pancaran-inland.site";
const BRIDGE_COOKIE_NAME = "pg_asset_bridge";
const CACHE_TTL_MS = 45000;
const ASSET_POS_META_TTL_MS = 300000;

interface UpstreamSession {
  cookieHeader: string;
  bearerToken: string;
  username: string;
  authenticatedAt: number;
}

export interface NormalizedGpsUnit {
  id: string;
  plate: string;
  driver: string;
  speed: number;
  status: "on_trip" | "pre_trip" | "end_trip";
  rawStatus: string;
  origin: string;
  destination: string;
  cargo: string;
  temp: string;
  signal: string;
  lat: number;
  lng: number;
  latLong: string;
  progress: number;
  bearing: number;
  ignition: boolean;
  fuel: number | null;
  locationName: string;
  odometer: number;
  customer: string;
  cdoNo: string;
  routeName: string;
  vendorName: string;
  gpsVendor: string;
  entity: string;
  ownership: string;
  tripId: string | number | null;
  positionTime: string;
  source: string;
}

interface CacheEntry {
  timestamp: number;
  units: NormalizedGpsUnit[];
  summary: Record<string, any>;
  username: string;
}

let memorySession: UpstreamSession | null = null;
let cachedPositions: CacheEntry | null = null;
let cachedAssetPosRows: { timestamp: number; rows: any[] } | null = null;
const positionsInFlight = new Map<string, Promise<{ statusCode: number; payload: any }>>();
const pendingMfaSessions = new Map<string, { initialCookies: string; username: string; expiresAt: number }>();

function hashMfaKey(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function storePendingMfa(token: string, initialCookies: string, username: string) {
  const now = Date.now();
  for (const [k, v] of pendingMfaSessions.entries()) {
    if (v.expiresAt < now) pendingMfaSessions.delete(k);
  }
  if (pendingMfaSessions.size > 50) {
    const oldestKey = pendingMfaSessions.keys().next().value;
    if (oldestKey) pendingMfaSessions.delete(oldestKey);
  }
  pendingMfaSessions.set(hashMfaKey(token), {
    initialCookies,
    username,
    expiresAt: now + 5 * 60 * 1000,
  });
}

function takePendingMfa(token: string) {
  const key = hashMfaKey(token);
  const entry = pendingMfaSessions.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    pendingMfaSessions.delete(key);
    return null;
  }
  return entry;
}

function getBridgeKey(): Buffer {
  const g = globalThis as any;
  const envSeed =
    process.env.ASSET_GPS_BRIDGE_SECRET ||
    process.env.PANCARAN_ASSET_PASSWORD ||
    "";
  if (envSeed) {
    return crypto.createHash("sha256").update(envSeed).digest();
  }
  if (!g.__pgAssetBridgeKey) {
    g.__pgAssetBridgeKey = crypto.randomBytes(32);
  }
  return g.__pgAssetBridgeKey;
}

function sealSessionCookie(session: UpstreamSession): string {
  const key = getBridgeKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const json = JSON.stringify(session);
  const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

function unsealSessionCookie(rawValue: string): UpstreamSession | null {
  try {
    const buf = Buffer.from(rawValue, "base64url");
    if (buf.length < 29) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const encrypted = buf.subarray(28);
    const key = getBridgeKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted);
    if (!parsed || (!parsed.cookieHeader && !parsed.bearerToken)) return null;
    return parsed as UpstreamSession;
  } catch {
    return null;
  }
}

function parseCookiesFromHeader(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return result;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) result[k] = v;
  }
  return result;
}

function setBridgeCookie(res: any, session: UpstreamSession | null, req?: any) {
  if (typeof res?.setHeader !== "function") return;
  const isHttps =
    req?.headers?.["x-forwarded-proto"] === "https" ||
    req?.protocol === "https" ||
    Boolean(process.env.VERCEL);

  const existing = res.getHeader?.("Set-Cookie");
  const existingArr = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];

  if (!session) {
    const expired = `${BRIDGE_COOKIE_NAME}=; Path=/; HttpOnly; Max-Age=0; SameSite=${isHttps ? "None; Secure" : "Lax"}`;
    res.setHeader("Set-Cookie", [...existingArr, expired]);
    return;
  }

  const sealed = sealSessionCookie(session);
  const attrs = [
    `${BRIDGE_COOKIE_NAME}=${sealed}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${60 * 60 * 24 * 7}`,
    isHttps ? "SameSite=None; Secure" : "SameSite=Lax",
  ];
  res.setHeader("Set-Cookie", [...existingArr, attrs.join("; ")]);
}

function extractSetCookies(response: Response): string {
  const h = response.headers as any;
  let cookies: string[] = [];
  if (typeof h.getSetCookie === "function") {
    cookies = h.getSetCookie();
  } else {
    const single = response.headers.get("set-cookie");
    if (single) cookies = [single];
  }
  return cookies
    .map((c) => String(c).split(";")[0].trim())
    .filter(Boolean)
    .join("; ");
}

function mergeCookieHeaders(c1?: string, c2?: string): string {
  const map = new Map<string, string>();
  for (const src of [c1, c2]) {
    if (!src) continue;
    for (const pair of src.split(";")) {
      const idx = pair.indexOf("=");
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k) map.set(k, v);
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function decodeBase32(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = secret.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotp(base32Secret: string): string {
  const key = decodeBase32(base32Secret);
  if (key.length === 0) {
    throw new Error("Format TOTP secret tidak valid");
  }
  const step = Math.floor(Date.now() / 1000 / 30);
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 0x100000000), 0);
  counter.writeUInt32BE(step >>> 0, 4);
  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binCode % 1_000_000).padStart(6, "0");
}

function maskEmail(email?: string): string {
  if (!email || !email.includes("@")) return "";
  const [local, domain] = email.split("@");
  const head = local.slice(0, Math.min(3, local.length));
  return `${head}***@${domain}`;
}

function getActiveSession(req?: any): UpstreamSession | null {
  const cookies = parseCookiesFromHeader(req?.headers?.cookie);
  const sealed = cookies[BRIDGE_COOKIE_NAME];
  if (sealed) {
    const unsealed = unsealSessionCookie(sealed);
    if (unsealed) {
      memorySession = unsealed;
      return unsealed;
    }
  }

  if (memorySession && (memorySession.cookieHeader || memorySession.bearerToken)) {
    return memorySession;
  }

  const envCookie = (process.env.PANCARAN_ASSET_COOKIE || "").trim();
  if (envCookie) {
    return {
      cookieHeader: envCookie.includes("=") ? envCookie : "",
      bearerToken: envCookie.includes("=") ? "" : envCookie.replace(/^Bearer\s+/i, ""),
      username: process.env.PANCARAN_ASSET_EMAIL || "env-session",
      authenticatedAt: Date.now(),
    };
  }

  return null;
}

function buildUpstreamHeaders(session: UpstreamSession): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "Pancaran-Smart-Monitor/1.0",
  };
  if (session.cookieHeader) headers.Cookie = session.cookieHeader;
  if (session.bearerToken) headers.Authorization = `Bearer ${session.bearerToken}`;
  return headers;
}

function normalizePlateKey(raw?: string): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function formatPlate(raw?: string): string {
  const clean = normalizePlateKey(raw);
  const m = clean.match(/^([A-Z]{1,2})(\d{1,4})([A-Z]{1,3})$/);
  if (m) return `${m[1]} ${m[2]} ${m[3]}`;
  return String(raw || "").trim().toUpperCase();
}

function mapUnitStatus(rawStatus?: string, speed?: number, ignition?: string | boolean): {
  status: "on_trip" | "pre_trip" | "end_trip";
  rawStatus: string;
} {
  const s = String(rawStatus || "").trim().toUpperCase();
  const spd = Number(speed) || 0;
  const ign = String(ignition ?? "").trim().toUpperCase();
  const isIgnOn = ign === "1" || ign === "ON" || ign === "TRUE" || ign === "ACTIVE";

  if (s === "MOVING" || spd > 3) {
    return { status: "on_trip", rawStatus: s || "MOVING" };
  }
  if (s === "IDLE" || (s === "PARKING" && isIgnOn)) {
    return { status: "pre_trip", rawStatus: s || "IDLE" };
  }
  if (s === "OFFLINE") {
    return { status: "end_trip", rawStatus: "OFFLINE" };
  }
  if (s === "PARKING") {
    return { status: "pre_trip", rawStatus: "PARKING" };
  }
  return { status: spd > 0 ? "on_trip" : "pre_trip", rawStatus: s || "LIVE" };
}

function formatCoordLabel(lat: number, lng: number): string {
  const latHem = lat < 0 ? "S" : "N";
  const lngHem = lng < 0 ? "W" : "E";
  return `${Math.abs(lat).toFixed(4)}° ${latHem}, ${Math.abs(lng).toFixed(4)}° ${lngHem}`;
}

export async function loginUpstreamAccount(opts: {
  email?: string;
  password?: string;
  totpSecret?: string;
  cookie?: string;
  req?: any;
  res?: any;
}): Promise<{ statusCode: number; payload: any }> {
  const manualCookie = (opts.cookie || "").trim();
  if (manualCookie) {
    const testSession: UpstreamSession = {
      cookieHeader: manualCookie.includes("=") ? manualCookie : "",
      bearerToken: manualCookie.includes("=") ? "" : manualCookie.replace(/^Bearer\s+/i, ""),
      username: opts.email || process.env.PANCARAN_ASSET_EMAIL || "cookie-session",
      authenticatedAt: Date.now(),
    };

    const verifyRes = await fetch(`${UPSTREAM_ORIGIN}/api/live-tracking/units?mode=hybrid`, {
      headers: buildUpstreamHeaders(testSession),
    });

    if (!verifyRes.ok) {
      return {
        statusCode: 401,
        payload: {
          success: false,
          code: "AUTH_FAILED",
          message: "Session cookie / token tidak valid atau sudah kadaluarsa.",
        },
      };
    }

    memorySession = testSession;
    cachedPositions = null;
    setBridgeCookie(opts.res, testSession, opts.req);
    return {
      statusCode: 200,
      payload: {
        success: true,
        status: "CONNECTED",
        username: maskEmail(testSession.username) || testSession.username,
        message: "Berhasil terhubung ke portal GPS Pancaran Inland.",
      },
    };
  }

  const email = (opts.email || process.env.PANCARAN_ASSET_EMAIL || "").trim();
  const password = opts.password || process.env.PANCARAN_ASSET_PASSWORD || "";
  const totpSecret = (opts.totpSecret || process.env.PANCARAN_ASSET_TOTP_SECRET || "").trim();

  if (!email || !password) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "AUTH_REQUIRED",
        hasEnvCreds: Boolean(process.env.PANCARAN_ASSET_EMAIL && process.env.PANCARAN_ASSET_PASSWORD),
        message: "Email dan password portal GPS wajib diisi atau diset di Environment Variables.",
      },
    };
  }

  const loginRes = await fetch(`${UPSTREAM_ORIGIN}/api/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Pancaran-Smart-Monitor/1.0",
    },
    body: JSON.stringify({ username: email, password }),
  });

  const initialCookies = extractSetCookies(loginRes);
  const loginJson: any = await loginRes.json().catch(() => ({}));

  if (!loginRes.ok) {
    return {
      statusCode: loginRes.status === 401 ? 401 : 400,
      payload: {
        success: false,
        code: "LOGIN_FAILED",
        message: loginJson?.message || "Username atau password portal GPS salah.",
      },
    };
  }

  if (loginJson?.mfaRequired) {
    const mfaToken = String(loginJson.mfaToken || "");
    const method = String(loginJson.method || "totp");

    if (totpSecret && method === "totp" && mfaToken) {
      const code = generateTotp(totpSecret);
      return verifyUpstreamMfa({
        mfaToken,
        code,
        initialCookies,
        username: email,
        req: opts.req,
        res: opts.res,
      });
    }

    if (mfaToken) {
      storePendingMfa(mfaToken, initialCookies, email);
    }

    return {
      statusCode: 200,
      payload: {
        success: false,
        code: "MFA_REQUIRED",
        status: "MFA_REQUIRED",
        mfaToken,
        method,
        emailHint: loginJson.emailHint || maskEmail(email),
        message:
          method === "email"
            ? "Masukkan 6 digit kode OTP yang dikirim ke email Anda."
            : "Akun menggunakan 2FA Authenticator. Masukkan 6 digit kode OTP dari aplikasi Authenticator Anda.",
      },
    };
  }

  const session: UpstreamSession = {
    cookieHeader: initialCookies,
    bearerToken: String(loginJson?.token || ""),
    username: email,
    authenticatedAt: Date.now(),
  };

  if (!session.cookieHeader && !session.bearerToken) {
    return {
      statusCode: 502,
      payload: {
        success: false,
        code: "NO_SESSION_RETURNED",
        message: "Portal login berhasil namun token sesi tidak diterima.",
      },
    };
  }

  memorySession = session;
  cachedPositions = null;
  setBridgeCookie(opts.res, session, opts.req);

  return {
    statusCode: 200,
    payload: {
      success: true,
      status: "CONNECTED",
      username: maskEmail(email),
      message: "Berhasil terhubung ke live GPS asset.pancaran-inland.site",
    },
  };
}

export async function verifyUpstreamMfa(opts: {
  mfaToken: string;
  code: string;
  initialCookies?: string;
  username?: string;
  req?: any;
  res?: any;
}): Promise<{ statusCode: number; payload: any }> {
  const mfaToken = String(opts.mfaToken || "").trim();
  const code = String(opts.code || "").replace(/\D/g, "").slice(0, 6);

  if (!mfaToken || code.length !== 6) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "INVALID_OTP",
        message: "Kode OTP harus terdiri dari 6 digit angka.",
      },
    };
  }

  const pending = takePendingMfa(mfaToken);
  const initialCookies = opts.initialCookies || pending?.initialCookies || "";
  const resolvedUsername = opts.username || pending?.username || process.env.PANCARAN_ASSET_EMAIL || "authenticated";

  const mfaRes = await fetch(`${UPSTREAM_ORIGIN}/api/auth/mfa/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Pancaran-Smart-Monitor/1.0",
      ...(initialCookies ? { Cookie: initialCookies } : {}),
    },
    body: JSON.stringify({ mfaToken, code }),
  });

  const verifyCookies = extractSetCookies(mfaRes);
  const verifyJson: any = await mfaRes.json().catch(() => ({}));

  if (!mfaRes.ok) {
    return {
      statusCode: 401,
      payload: {
        success: false,
        code: "MFA_INVALID",
        message: verifyJson?.message || "Kode OTP salah atau sudah kadaluarsa. Silakan coba kode terbaru.",
      },
    };
  }

  pendingMfaSessions.delete(hashMfaKey(mfaToken));
  const combinedCookie = mergeCookieHeaders(initialCookies, verifyCookies);
  const bearerToken = String(verifyJson?.token || "");

  if (!combinedCookie && !bearerToken) {
    return {
      statusCode: 502,
      payload: {
        success: false,
        code: "NO_SESSION_RETURNED",
        message: "Verifikasi MFA berhasil namun sesi cookie/token tidak ditemukan.",
      },
    };
  }

  const session: UpstreamSession = {
    cookieHeader: combinedCookie,
    bearerToken,
    username: resolvedUsername,
    authenticatedAt: Date.now(),
  };

  memorySession = session;
  cachedPositions = null;
  setBridgeCookie(opts.res, session, opts.req);

  return {
    statusCode: 200,
    payload: {
      success: true,
      status: "CONNECTED",
      username: maskEmail(session.username),
      message: "OTP terverifikasi! Koneksi live GPS aktif.",
    },
  };
}

export function disconnectUpstreamSession(req?: any, res?: any) {
  memorySession = null;
  cachedPositions = null;
  setBridgeCookie(res, null, req);
  return {
    statusCode: 200,
    payload: {
      success: true,
      status: "DISCONNECTED",
      message: "Koneksi live GPS diputuskan.",
    },
  };
}

export function getAssetGpsStatus(req?: any) {
  const session = getActiveSession(req);
  const hasEnvCreds = Boolean(
    process.env.PANCARAN_ASSET_EMAIL && process.env.PANCARAN_ASSET_PASSWORD
  );
  const hasTotpSecret = Boolean(process.env.PANCARAN_ASSET_TOTP_SECRET);

  return {
    statusCode: 200,
    payload: {
      success: true,
      connected: Boolean(session),
      hasEnvCreds,
      hasTotpSecret,
      emailHint: maskEmail(session?.username || process.env.PANCARAN_ASSET_EMAIL),
      upstreamUrl: UPSTREAM_ORIGIN,
      lastSyncAt: cachedPositions ? new Date(cachedPositions.timestamp).toISOString() : null,
      unitCount: cachedPositions?.units.length || 0,
    },
  };
}

async function fetchUpstreamPositionsWithSession(
  session: UpstreamSession,
  forceRefresh = false
): Promise<{ ok: boolean; status: number; units: NormalizedGpsUnit[]; summary: Record<string, any> }> {
  const headers = buildUpstreamHeaders(session);
  const needAssetPos =
    forceRefresh ||
    !cachedAssetPosRows ||
    Date.now() - cachedAssetPosRows.timestamp >= ASSET_POS_META_TTL_MS;

  const [liveRes, posRes] = await Promise.allSettled([
    fetch(`${UPSTREAM_ORIGIN}/api/live-tracking/units?mode=hybrid`, { headers }),
    needAssetPos
      ? fetch(`${UPSTREAM_ORIGIN}/api/reports/asset-positions?limit=5000&staleDays=7`, { headers })
      : Promise.resolve(null as any),
  ]);

  let liveOk = false;
  let posOk = Boolean(!needAssetPos && cachedAssetPosRows);
  let unauthorized = false;
  let liveRows: any[] = [];
  let liveSummary: Record<string, any> = {};
  let posRows: any[] = cachedAssetPosRows?.rows || [];

  if (liveRes.status === "fulfilled") {
    if (liveRes.value.status === 401) {
      unauthorized = true;
    } else if (liveRes.value.ok) {
      liveOk = true;
      const json: any = await liveRes.value.json().catch(() => ({}));
      liveRows = Array.isArray(json?.rows) ? json.rows : Array.isArray(json) ? json : [];
      liveSummary = json?.summary || {};
    }
  }

  if (needAssetPos && posRes.status === "fulfilled" && posRes.value) {
    if (posRes.value.status === 401) {
      unauthorized = true;
    } else if (posRes.value.ok) {
      posOk = true;
      const json: any = await posRes.value.json().catch(() => ({}));
      posRows = Array.isArray(json?.rows) ? json.rows : Array.isArray(json) ? json : [];
      if (posRows.length > 0) {
        cachedAssetPosRows = { timestamp: Date.now(), rows: posRows };
      }
    }
  }

  if (!liveOk && !posOk) {
    return {
      ok: false,
      status: unauthorized ? 401 : 502,
      units: [],
      summary: {},
    };
  }

  // Index asset-positions by normalized nopol for telemetry enrichment (odometer, ignition, vendor, address)
  const posByPlate = new Map<string, any>();
  for (const row of posRows) {
    const key = normalizePlateKey(row?.assetNopol || row?.nopol || row?.plate);
    if (key && !posByPlate.has(key)) {
      posByPlate.set(key, row);
    }
  }

  const mergedByPlate = new Map<string, NormalizedGpsUnit>();

  const upsertUnit = (raw: any, fromLiveTracking: boolean) => {
    const rawPlate = raw?.nopol || raw?.assetNopol || raw?.plate || raw?.registration || "";
    const plateKey = normalizePlateKey(rawPlate);
    if (!plateKey) return;

    const enrich = fromLiveTracking ? posByPlate.get(plateKey) : null;
    const lat = Number(raw?.lat ?? raw?.latitude ?? enrich?.latitude);
    const lng = Number(raw?.lng ?? raw?.longitude ?? enrich?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) {
      return;
    }

    const speedNum = Number(raw?.speed ?? raw?.gpsSpeed ?? enrich?.gpsSpeed ?? 0);
    const speed = Number.isFinite(speedNum) ? Math.max(0, Math.round(speedNum)) : 0;
    const headingNum = Number(raw?.heading ?? raw?.bearing ?? raw?.gpsHeading ?? enrich?.gpsHeading ?? 0);
    const bearing = Number.isFinite(headingNum) ? ((Math.round(headingNum) % 360) + 360) % 360 : 0;
    const odoNum = Number(raw?.gpsOdometer ?? enrich?.gpsOdometer ?? raw?.odometer ?? 0);
    const odometer = Number.isFinite(odoNum) ? Math.round(odoNum) : 0;

    const ignitionRaw = raw?.gpsIgnitionStatus ?? enrich?.gpsIgnitionStatus ?? "";
    const { status, rawStatus } = mapUnitStatus(raw?.status, speed, ignitionRaw);
    const ignUpper = String(ignitionRaw).toUpperCase();
    const ignition =
      ignUpper === "1" || ignUpper === "ON" || ignUpper === "TRUE" || speed > 0 || rawStatus === "MOVING" || rawStatus === "IDLE";

    const driver =
      String(raw?.driverName || raw?.pic || enrich?.pic || "").trim() ||
      (raw?.entity ? `${raw.entity} Fleet Driver` : "Driver Standby");

    const locationName =
      String(
        enrich?.gpsAddress ||
          raw?.gpsAddress ||
          raw?.locationName ||
          raw?.address ||
          (enrich?.location && enrich.location !== "-" ? enrich.location : "") ||
          raw?.routeName ||
          ""
      ).trim() || formatCoordLabel(lat, lng);

    const routeName = String(raw?.routeName || "").trim();
    const routeParts = routeName.split(/\s*[-–>→]\s*/).filter(Boolean);
    const origin = routeParts[0] || String(raw?.entity || enrich?.projectBase || "Pancaran Depot").trim();
    const destination =
      routeParts.length > 1
        ? routeParts[routeParts.length - 1]
        : String(raw?.customerName || enrich?.customer || "Tujuan Pengiriman").trim();

    const gpsVendor = String(
      enrich?.gpsVendorCode || raw?.gpsVendorCode || raw?.vendorName || raw?.positionSource || "GPS Live"
    ).trim();

    const positionTime = String(
      raw?.positionTime || raw?.gpsPositionTime || enrich?.gpsPositionTime || enrich?.lastScan || raw?.lastScan || ""
    ).trim();

    const fuelRaw = raw?.fuel ?? raw?.fuelLevel ?? enrich?.fuelLevel;
    const fuel = fuelRaw != null && Number.isFinite(Number(fuelRaw)) ? Math.round(Number(fuelRaw)) : null;

    const existing = mergedByPlate.get(plateKey);
    if (existing && !fromLiveTracking) return;

    mergedByPlate.set(plateKey, {
      id: `PA-${plateKey}`,
      plate: formatPlate(rawPlate),
      driver,
      speed,
      status,
      rawStatus,
      origin,
      destination,
      cargo: String(raw?.cargoType || enrich?.assetUnitType || raw?.vesselType || "Commercial Freight").trim(),
      temp: "Normal",
      signal: rawStatus === "OFFLINE" ? "Offline (Last Fix)" : `Live (${gpsVendor || "GPS"})`,
      lat,
      lng,
      latLong: formatCoordLabel(lat, lng),
      progress: status === "end_trip" ? 1 : status === "on_trip" ? 0.55 : 0.1,
      bearing,
      ignition,
      fuel,
      locationName,
      odometer,
      customer: String(raw?.customerName || enrich?.customer || enrich?.customersGroup || "").trim(),
      cdoNo: String(raw?.cdoNo || raw?.planCdoNo || "").trim(),
      routeName,
      vendorName: String(raw?.vendorName || "").trim(),
      gpsVendor,
      entity: String(raw?.entity || "").trim(),
      ownership: String(raw?.ownership || "PANCARAN").trim(),
      tripId: raw?.tripId ?? null,
      positionTime,
      source: "asset.pancaran-inland.site",
    });
  };

  for (const row of liveRows) upsertUnit(row, true);
  for (const row of posRows) upsertUnit(row, false);

  const units = Array.from(mergedByPlate.values()).sort((a, b) => {
    const rank = (s: string) => (s === "on_trip" ? 0 : s === "pre_trip" ? 1 : 2);
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    return b.speed - a.speed || a.plate.localeCompare(b.plate);
  });

  return {
    ok: true,
    status: 200,
    units,
    summary: {
      ...liveSummary,
      total: units.length,
      moving: units.filter((u) => u.rawStatus === "MOVING").length,
      idle: units.filter((u) => u.rawStatus === "IDLE").length,
      parking: units.filter((u) => u.rawStatus === "PARKING").length,
      offline: units.filter((u) => u.rawStatus === "OFFLINE").length,
    },
  };
}

export async function getLiveAssetPositions(opts: {
  req?: any;
  res?: any;
  forceRefresh?: boolean;
}): Promise<{ statusCode: number; payload: any }> {
  const { req, res, forceRefresh } = opts;

  if (!forceRefresh && cachedPositions && Date.now() - cachedPositions.timestamp < CACHE_TTL_MS) {
    return {
      statusCode: 200,
      payload: {
        success: true,
        connected: true,
        cached: true,
        source: UPSTREAM_ORIGIN,
        username: maskEmail(cachedPositions.username),
        total: cachedPositions.units.length,
        summary: cachedPositions.summary,
        units: cachedPositions.units,
        fetchedAt: new Date(cachedPositions.timestamp).toISOString(),
      },
    };
  }

  let session = getActiveSession(req);
  const hasEnvCreds = Boolean(
    process.env.PANCARAN_ASSET_EMAIL && process.env.PANCARAN_ASSET_PASSWORD
  );

  // If no session yet and env credentials exist, attempt server-side login automatically
  if (!session && hasEnvCreds) {
    const autoLogin = await loginUpstreamAccount({ req, res });
    if (!autoLogin.payload?.success) {
      return {
        statusCode: autoLogin.statusCode === 200 ? 401 : autoLogin.statusCode,
        payload: {
          ...autoLogin.payload,
          hasEnvCreds: true,
        },
      };
    }
    session = getActiveSession(req);
  }

  if (!session) {
    return {
      statusCode: 401,
      payload: {
        success: false,
        code: "AUTH_REQUIRED",
        hasEnvCreds,
        emailHint: maskEmail(process.env.PANCARAN_ASSET_EMAIL),
        message: "Portal GPS belum terhubung. Silakan login atau masukkan OTP 2FA.",
      },
    };
  }

  const dedupeKey = `${session.username}:${session.bearerToken || session.cookieHeader}`;
  if (!forceRefresh) {
    const pending = positionsInFlight.get(dedupeKey);
    if (pending) return pending;
  }

  const runLiveFetch = async (): Promise<{ statusCode: number; payload: any }> => {
    let result = await fetchUpstreamPositionsWithSession(session!, Boolean(forceRefresh));

    // If session expired (401), clear memory session and try silent re-login if env + totp exist
    if (!result.ok && result.status === 401) {
      memorySession = null;
      setBridgeCookie(res, null, req);

      if (hasEnvCreds) {
        const retryLogin = await loginUpstreamAccount({ req, res });
        if (retryLogin.payload?.success) {
          const refreshed = getActiveSession(req);
          if (refreshed) {
            result = await fetchUpstreamPositionsWithSession(refreshed, Boolean(forceRefresh));
          }
        } else {
          return {
            statusCode: 401,
            payload: {
              ...retryLogin.payload,
              hasEnvCreds: true,
            },
          };
        }
      }

      if (!result.ok) {
        return {
          statusCode: 401,
          payload: {
            success: false,
            code: "AUTH_REQUIRED",
            hasEnvCreds,
            emailHint: maskEmail(process.env.PANCARAN_ASSET_EMAIL),
            message: "Sesi portal GPS berakhir. Silakan verifikasi ulang koneksi.",
          },
        };
      }
    }

    if (!result.ok) {
      return {
        statusCode: 502,
        payload: {
          success: false,
          code: "UPSTREAM_ERROR",
          message: "Gagal mengambil posisi GPS dari portal asset.pancaran-inland.site",
        },
      };
    }

    cachedPositions = {
      timestamp: Date.now(),
      units: result.units,
      summary: result.summary,
      username: session!.username,
    };

    return {
      statusCode: 200,
      payload: {
        success: true,
        connected: true,
        cached: false,
        source: UPSTREAM_ORIGIN,
        username: maskEmail(session!.username),
        total: result.units.length,
        summary: result.summary,
        units: result.units,
        fetchedAt: new Date(cachedPositions.timestamp).toISOString(),
      },
    };
  };

  if (forceRefresh) return runLiveFetch();
  const promise = runLiveFetch().finally(() => {
    positionsInFlight.delete(dedupeKey);
  });
  positionsInFlight.set(dedupeKey, promise);
  return promise;
}
