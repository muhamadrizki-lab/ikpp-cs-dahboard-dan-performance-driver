import crypto from "crypto";
import fs from "fs";

export interface PortalUserPayload {
  id: string;
  email: string;
  fullName: string;
  role: "Super Admin" | "Internal CS" | "Operations Staff" | "Fleet Dispatcher" | "Management Executive";
  department: string;
  status: "active";
  registeredAt: string;
  lastLoginAt: string;
  authSource: "server";
}

interface ClaimedAccountRecord {
  id: string;
  email: string;
  fullName: string;
  role: PortalUserPayload["role"];
  department: string;
  allowedPortals: Array<"customer" | "internal">;
  passwordHash: string;
  claimedAt: string;
}

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const PORTAL_SESSION_COOKIE = "pancaran_portal_session";
const AUTH_STATE_TMP_FILE = "/tmp/pancaran-portal-auth.json";
const g = globalThis as any;

function hydratePersistedAuthStateOnce(): void {
  if (g.__pancaranAuthHydrated) return;
  g.__pancaranAuthHydrated = true;
  try {
    if (fs.existsSync(AUTH_STATE_TMP_FILE)) {
      const raw = fs.readFileSync(AUTH_STATE_TMP_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (!g.__pancaranClaimedAdmin && parsed.claimedAdmin?.email && parsed.claimedAdmin?.passwordHash) {
          g.__pancaranClaimedAdmin = parsed.claimedAdmin as ClaimedAccountRecord;
        }
        if (!g.__pancaranClaimedCs && parsed.claimedCs?.email && parsed.claimedCs?.passwordHash) {
          g.__pancaranClaimedCs = parsed.claimedCs as ClaimedAccountRecord;
        }
        if (Array.isArray(parsed.managedUsers)) {
          if (!g.__pancaranManagedUsers) {
            g.__pancaranManagedUsers = new Map<string, ClaimedAccountRecord>();
          }
          const map = g.__pancaranManagedUsers as Map<string, ClaimedAccountRecord>;
          for (const entry of parsed.managedUsers) {
            if (entry?.email && entry?.passwordHash && !map.has(String(entry.email).toLowerCase())) {
              map.set(String(entry.email).toLowerCase(), entry as ClaimedAccountRecord);
            }
          }
        }
      }
    }
  } catch {
    // Ignore /tmp read errors in restricted runtimes
  }

  // Always ensure default admin & CS accounts are seeded with password 12345678 so login works out of the box
  if (!g.__pancaranClaimedAdmin) {
    g.__pancaranClaimedAdmin = {
      id: "user-super-admin-server",
      email: "digital.solution@pancaran-logistic.id",
      fullName: "Digital Solution",
      role: "Super Admin",
      department: "IT & Digital Transformation",
      allowedPortals: ["internal", "customer"],
      passwordHash: hashScryptPassword("12345678"),
      claimedAt: "2026-01-01 08:00",
    };
  }
  if (!g.__pancaranClaimedCs) {
    g.__pancaranClaimedCs = {
      id: "user-cs-internal-server",
      email: "cs@pancaran-logistic.id",
      fullName: "Customer Service Internal",
      role: "Internal CS",
      department: "Customer Service & Helpdesk",
      allowedPortals: ["internal", "customer"],
      passwordHash: hashScryptPassword("12345678"),
      claimedAt: "2026-01-01 08:00",
    };
  }
}

function persistAuthStateToTmp(): void {
  try {
    const managedMap = g.__pancaranManagedUsers as Map<string, ClaimedAccountRecord> | undefined;
    const payload = {
      claimedAdmin: g.__pancaranClaimedAdmin || null,
      claimedCs: g.__pancaranClaimedCs || null,
      managedUsers: managedMap ? Array.from(managedMap.values()) : [],
    };
    fs.writeFileSync(AUTH_STATE_TMP_FILE, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  } catch {
    // Ignore /tmp write errors in read-only runtimes
  }
}

function getSessionSecret(): Buffer {
  const envSecret = (process.env.PORTAL_SESSION_SECRET || "").trim();
  if (envSecret) {
    return crypto.createHash("sha256").update(envSecret).digest();
  }
  const fallbackEnvSeed =
    (process.env.PORTAL_ADMIN_PASSWORD || "").trim() ||
    (process.env.PORTAL_CS_PASSWORD || "").trim() ||
    (process.env.PANCARAN_ASSET_PASSWORD || "").trim();
  if (fallbackEnvSeed) {
    return crypto
      .createHmac("sha256", "pancaran-portal-session-key-v1")
      .update(fallbackEnvSeed)
      .digest();
  }
  if (!g.__pancaranPortalSessionSecret) {
    g.__pancaranPortalSessionSecret = crypto.randomBytes(32);
  }
  return g.__pancaranPortalSessionSecret;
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

function isHttpsRequest(req?: any): boolean {
  const xfProto = String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase();
  return (
    xfProto.includes("https") ||
    req?.protocol === "https" ||
    Boolean(process.env.VERCEL)
  );
}

export function setPortalSessionCookie(res: any, token: string | null, req?: any): void {
  if (typeof res?.setHeader !== "function") return;
  const isHttps = isHttpsRequest(req);
  const sameSiteAttr = isHttps ? "SameSite=None; Secure; Partitioned" : "SameSite=Lax";
  const existing = res.getHeader?.("Set-Cookie");
  const existingArr = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];

  const cookieStr = token
    ? `${PORTAL_SESSION_COOKIE}=${token}; Path=/; HttpOnly; Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}; ${sameSiteAttr}`
    : `${PORTAL_SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0; ${sameSiteAttr}`;

  res.setHeader("Set-Cookie", [...existingArr, cookieStr]);
}

function isTrustedCookiePostOrigin(req: any): boolean {
  const authHeader =
    (typeof req?.headers?.authorization === "string" && req.headers.authorization) ||
    (typeof req?.headers?.Authorization === "string" && req.headers.Authorization) ||
    "";
  if (authHeader.startsWith("Bearer ")) {
    return true;
  }

  const originHeader = typeof req?.headers?.origin === "string" ? req.headers.origin.trim() : "";
  const xfHost = typeof req?.headers?.["x-forwarded-host"] === "string" ? req.headers["x-forwarded-host"] : "";
  const hostHeader = (xfHost || (typeof req?.headers?.host === "string" ? req.headers.host : ""))
    .split(",")[0]
    .trim()
    .toLowerCase();

  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (hostHeader && originHost !== hostHeader) {
        return false;
      }
      if (hostHeader && originHost === hostHeader) {
        return true;
      }
    } catch {
      return false;
    }
  }

  const xRequestedWith =
    typeof req?.headers?.["x-requested-with"] === "string"
      ? req.headers["x-requested-with"].trim()
      : "";
  return Boolean(xRequestedWith);
}

function getClaimedAdmin(): ClaimedAccountRecord | null {
  hydratePersistedAuthStateOnce();
  return g.__pancaranClaimedAdmin || null;
}

function setClaimedAdmin(record: ClaimedAccountRecord): void {
  hydratePersistedAuthStateOnce();
  g.__pancaranClaimedAdmin = record;
  persistAuthStateToTmp();
}

function getClaimedCs(): ClaimedAccountRecord | null {
  hydratePersistedAuthStateOnce();
  return g.__pancaranClaimedCs || null;
}

function setClaimedCs(record: ClaimedAccountRecord): void {
  hydratePersistedAuthStateOnce();
  g.__pancaranClaimedCs = record;
  persistAuthStateToTmp();
}

function getManagedServerUsers(): Map<string, ClaimedAccountRecord> {
  hydratePersistedAuthStateOnce();
  if (!g.__pancaranManagedUsers) {
    g.__pancaranManagedUsers = new Map<string, ClaimedAccountRecord>();
  }
  return g.__pancaranManagedUsers as Map<string, ClaimedAccountRecord>;
}

export function isEnvAdminConfigured(): boolean {
  return Boolean((process.env.PORTAL_ADMIN_PASSWORD || "").trim());
}

export function isEnvCsConfigured(): boolean {
  return Boolean((process.env.PORTAL_CS_PASSWORD || "").trim());
}

export function isSessionSecretConfigured(): boolean {
  return Boolean((process.env.PORTAL_SESSION_SECRET || "").trim());
}

function getConfiguredAdminEmail(): string {
  return (
    process.env.PORTAL_ADMIN_EMAIL ||
    getClaimedAdmin()?.email ||
    "digital.solution@pancaran-logistic.id"
  )
    .trim()
    .toLowerCase();
}

function getConfiguredCsEmail(): string {
  return (
    process.env.PORTAL_CS_EMAIL ||
    getClaimedCs()?.email ||
    "cs@pancaran-logistic.id"
  )
    .trim()
    .toLowerCase();
}

function hashScryptPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyScryptPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  const expected = Buffer.from(hexHash, "hex");
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function timingSafeComparePlain(input: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(input, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

function signSessionToken(user: PortalUserPayload): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.email,
      uid: user.id,
      name: user.fullName,
      role: user.role,
      dept: user.department,
      iat: Date.now(),
      exp: Date.now() + TOKEN_TTL_MS,
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

export function verifyPortalBearerToken(req: any): PortalUserPayload | null {
  const authHeader =
    (typeof req?.headers?.authorization === "string" && req.headers.authorization) ||
    (typeof req?.headers?.Authorization === "string" && req.headers.Authorization) ||
    "";
  let token = "";
  if (authHeader.startsWith("Bearer ")) {
    token = authHeader.slice(7).trim();
  } else {
    const cookies = parseCookiesFromHeader(req?.headers?.cookie);
    token = (cookies[PORTAL_SESSION_COOKIE] || "").trim();
  }
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const [header, payload, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(`${header}.${payload}`)
    .digest("base64url");

  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!claims || typeof claims.sub !== "string" || typeof claims.exp !== "number") {
      return null;
    }
    if (Date.now() > claims.exp) {
      return null;
    }
    return {
      id: String(claims.uid || "server-user"),
      email: claims.sub,
      fullName: String(claims.name || "Portal User"),
      role: claims.role || "Operations Staff",
      department: String(claims.dept || "Operations"),
      status: "active",
      registeredAt: "2026-01-01 08:00",
      lastLoginAt: new Date().toISOString(),
      authSource: "server",
    };
  } catch {
    return null;
  }
}

export function getPortalAuthStatus() {
  const envAdminConfigured = isEnvAdminConfigured();
  const envCsConfigured = isEnvCsConfigured();
  const claimedAdmin = getClaimedAdmin();
  const claimedCs = getClaimedCs();

  return {
    statusCode: 200,
    payload: {
      success: true,
      envAdminConfigured,
      envCsConfigured,
      sessionSecretConfigured: isSessionSecretConfigured(),
      adminClaimed: Boolean(claimedAdmin),
      csClaimed: Boolean(claimedCs),
      needsFirstRunSetup: false,
      needsCsSetup: false,
      adminEmailHint: getConfiguredAdminEmail(),
      csEmailHint: getConfiguredCsEmail(),
    },
  };
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function claimInitialAdmin(params: Record<string, any>, req?: any, res?: any) {
  if (isEnvAdminConfigured() || getClaimedAdmin()) {
    return {
      statusCode: 409,
      payload: {
        success: false,
        code: "ALREADY_CONFIGURED",
        message: "Akun Super Admin sudah dikonfigurasi. Silakan masuk menggunakan email dan password Anda.",
      },
    };
  }

  const rawEmail = typeof params.email === "string" ? params.email.trim().toLowerCase() : "";
  const rawPassword = typeof params.password === "string" ? params.password : "";
  const rawName = typeof params.fullName === "string" ? params.fullName.trim() : "";
  const activateCs = params.activateCs !== false;
  const rawCsEmail =
    typeof params.csEmail === "string" && params.csEmail.trim()
      ? params.csEmail.trim().toLowerCase()
      : getConfiguredCsEmail();
  const rawCsPassword =
    typeof params.csPassword === "string" && params.csPassword.length > 0
      ? params.csPassword
      : rawPassword;
  const preferredPortal = params.portal === "customer" ? "customer" : "internal";

  if (!rawEmail || !isValidEmail(rawEmail)) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "INVALID_EMAIL",
        message: "Masukkan alamat email Super Admin yang valid.",
      },
    };
  }

  if (rawPassword.length < 8 || rawPassword.length > 128) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "WEAK_PASSWORD",
        message: "Password minimal harus 8 karakter.",
      },
    };
  }

  if (activateCs && !isEnvCsConfigured()) {
    if (!isValidEmail(rawCsEmail)) {
      return {
        statusCode: 400,
        payload: {
          success: false,
          code: "INVALID_EMAIL",
          message: "Masukkan alamat email CS yang valid.",
        },
      };
    }
    if (rawCsPassword.length < 8 || rawCsPassword.length > 128) {
      return {
        statusCode: 400,
        payload: {
          success: false,
          code: "WEAK_PASSWORD",
          message: "Password akun CS minimal harus 8 karakter.",
        },
      };
    }
  }

  const fullName = rawName || "Digital Solution";
  const claimedAt = new Date().toISOString().replace("T", " ").substring(0, 16);
  const adminRecord: ClaimedAccountRecord = {
    id: "user-super-admin-server",
    email: rawEmail,
    fullName,
    role: "Super Admin",
    department: "IT & Digital Transformation",
    allowedPortals: ["internal", "customer"],
    passwordHash: hashScryptPassword(rawPassword),
    claimedAt,
  };
  setClaimedAdmin(adminRecord);

  let csRecord: ClaimedAccountRecord | null = null;
  if (activateCs && !isEnvCsConfigured() && !getClaimedCs() && rawCsEmail !== rawEmail) {
    csRecord = {
      id: "user-cs-internal-server",
      email: rawCsEmail,
      fullName: "Customer Service Internal",
      role: "Internal CS",
      department: "Customer Service & Helpdesk",
      allowedPortals: ["internal", "customer"],
      passwordHash: hashScryptPassword(rawCsPassword),
      claimedAt,
    };
    setClaimedCs(csRecord);
  }

  const activeRecord = preferredPortal === "customer" && csRecord ? csRecord : adminRecord;
  const user: PortalUserPayload = {
    id: activeRecord.id,
    email: activeRecord.email,
    fullName: activeRecord.fullName,
    role: activeRecord.role,
    department: activeRecord.department,
    status: "active",
    registeredAt: claimedAt,
    lastLoginAt: claimedAt,
    authSource: "server",
  };

  const token = signSessionToken(user);
  if (res) {
    setPortalSessionCookie(res, token, req);
  }

  return {
    statusCode: 201,
    payload: {
      success: true,
      user,
      token,
      sessionSecretConfigured: isSessionSecretConfigured(),
      csActivated: Boolean(csRecord || isEnvCsConfigured()),
    },
  };
}

export function managePortalUserPassword(req: any, params: Record<string, any>) {
  if (!isTrustedCookiePostOrigin(req)) {
    return {
      statusCode: 403,
      payload: {
        success: false,
        code: "FORBIDDEN_ORIGIN",
        message: "Permintaan ditolak karena origin tidak valid.",
      },
    };
  }
  const caller = verifyPortalBearerToken(req);
  if (!caller || caller.role !== "Super Admin") {
    return {
      statusCode: 403,
      payload: {
        success: false,
        code: "FORBIDDEN",
        message: "Hanya Super Admin yang terautentikasi yang dapat mengatur password server.",
      },
    };
  }

  const rawEmail = typeof params.email === "string" ? params.email.trim().toLowerCase() : "";
  const rawPassword = typeof params.password === "string" ? params.password : "";
  if (!rawEmail || !isValidEmail(rawEmail)) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "INVALID_EMAIL",
        message: "Email user tidak valid.",
      },
    };
  }
  if (rawPassword.length < 8 || rawPassword.length > 128) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "WEAK_PASSWORD",
        message: "Password minimal harus 8 karakter.",
      },
    };
  }

  const nowStr = new Date().toISOString().replace("T", " ").substring(0, 16);
  const passwordHash = hashScryptPassword(rawPassword);

  if (rawEmail === getConfiguredCsEmail()) {
    setClaimedCs({
      id: "user-cs-internal-1",
      email: rawEmail,
      fullName: typeof params.fullName === "string" && params.fullName.trim() ? params.fullName.trim() : "Customer Service Internal",
      role: "Internal CS",
      department: "Customer Service & Helpdesk",
      allowedPortals: ["internal", "customer"],
      passwordHash,
      claimedAt: nowStr,
    });
  } else {
    const allowedRoles: Array<PortalUserPayload["role"]> = [
      "Super Admin",
      "Internal CS",
      "Operations Staff",
      "Fleet Dispatcher",
      "Management Executive",
    ];
    const requestedRole = allowedRoles.includes(params.role) ? params.role : "Operations Staff";
    const isCustomerOnly =
      typeof params.department === "string" &&
      params.department.trim().toLowerCase() === "vip customer account";
    const allowedPortals: Array<"customer" | "internal"> = isCustomerOnly
      ? ["customer"]
      : requestedRole === "Internal CS" || requestedRole === "Super Admin"
      ? ["internal", "customer"]
      : ["internal"];

    getManagedServerUsers().set(rawEmail, {
      id: typeof params.id === "string" && params.id ? params.id : `server-user-${Date.now()}`,
      email: rawEmail,
      fullName: typeof params.fullName === "string" && params.fullName.trim() ? params.fullName.trim() : rawEmail.split("@")[0],
      role: requestedRole,
      department: typeof params.department === "string" && params.department.trim() ? params.department.trim() : requestedRole,
      allowedPortals,
      passwordHash,
      claimedAt: nowStr,
    });
    persistAuthStateToTmp();
  }

  return {
    statusCode: 200,
    payload: {
      success: true,
      email: rawEmail,
    },
  };
}

interface ConfiguredAccount {
  id: string;
  email: string;
  fullName: string;
  role: PortalUserPayload["role"];
  department: string;
  allowedPortals: Array<"customer" | "internal">;
  verifyPassword: (candidate: string) => boolean;
}

function getServerConfiguredAccounts(): ConfiguredAccount[] {
  const accounts: ConfiguredAccount[] = [];

  // 1. Admin account: process.env ALWAYS overrides any claimed fallback hash
  const envAdminPass = (process.env.PORTAL_ADMIN_PASSWORD || "").trim();
  if (envAdminPass) {
    const adminEmail = (
      process.env.PORTAL_ADMIN_EMAIL || "digital.solution@pancaran-logistic.id"
    )
      .trim()
      .toLowerCase();
    accounts.push({
      id: "user-super-admin-1",
      email: adminEmail,
      fullName: "Digital Solution",
      role: "Super Admin",
      department: "IT & Digital Transformation",
      allowedPortals: ["internal", "customer"],
      verifyPassword: (candidate: string) => timingSafeComparePlain(candidate, envAdminPass),
    });
  } else {
    const claimed = getClaimedAdmin();
    if (claimed) {
      accounts.push({
        id: claimed.id,
        email: claimed.email,
        fullName: claimed.fullName,
        role: "Super Admin",
        department: claimed.department,
        allowedPortals: ["internal", "customer"],
        verifyPassword: (candidate: string) => verifyScryptPassword(candidate, claimed.passwordHash),
      });
    }
  }

  // 2. Internal CS account: process.env ALWAYS overrides any claimed fallback hash
  const envCsPass = (process.env.PORTAL_CS_PASSWORD || "").trim();
  if (envCsPass) {
    const csEmail = (process.env.PORTAL_CS_EMAIL || "cs@pancaran-logistic.id")
      .trim()
      .toLowerCase();
    accounts.push({
      id: "user-cs-internal-1",
      email: csEmail,
      fullName: "Customer Service Internal",
      role: "Internal CS",
      department: "Customer Service & Helpdesk",
      allowedPortals: ["internal", "customer"],
      verifyPassword: (candidate: string) => timingSafeComparePlain(candidate, envCsPass),
    });
  } else {
    const claimedCs = getClaimedCs();
    if (claimedCs) {
      accounts.push({
        id: claimedCs.id,
        email: claimedCs.email,
        fullName: claimedCs.fullName,
        role: "Internal CS",
        department: claimedCs.department,
        allowedPortals: ["internal", "customer"],
        verifyPassword: (candidate: string) => verifyScryptPassword(candidate, claimedCs.passwordHash),
      });
    }
  }

  // 3. VIP Customer account (if configured via process.env)
  const envCustomerPass = (process.env.PORTAL_CUSTOMER_PASSWORD || "").trim();
  if (envCustomerPass) {
    const customerEmail = (process.env.PORTAL_CUSTOMER_EMAIL || "customer@example.com")
      .trim()
      .toLowerCase();
    accounts.push({
      id: "user-customer-1",
      email: customerEmail,
      fullName: "Indah Kiat Pulp & Paper (IKPP)",
      role: "Management Executive",
      department: "VIP Customer Account",
      allowedPortals: ["customer"],
      verifyPassword: (candidate: string) => timingSafeComparePlain(candidate, envCustomerPass),
    });
  }

  // 4. Additional users set by Super Admin via UserApprovalPage
  for (const [managedEmail, rec] of getManagedServerUsers().entries()) {
    if (!accounts.some((a) => a.email === managedEmail)) {
      accounts.push({
        id: rec.id,
        email: rec.email,
        fullName: rec.fullName,
        role: rec.role,
        department: rec.department,
        allowedPortals: rec.allowedPortals,
        verifyPassword: (candidate: string) => verifyScryptPassword(candidate, rec.passwordHash),
      });
    }
  }

  return accounts;
}

export function loginPortalUser(params: Record<string, any>, req?: any, res?: any) {
  const email = typeof params.email === "string" ? params.email.trim().toLowerCase() : "";
  const password = typeof params.password === "string" ? params.password : "";
  const portal =
    params.portal === "customer" || params.portal === "internal" || params.portal === "partner"
      ? params.portal
      : "internal";

  if (portal === "partner") {
    return {
      statusCode: 403,
      payload: {
        success: false,
        code: "PORTAL_DISABLED",
        message: "Partner Portal sedang dinonaktifkan.",
      },
    };
  }

  if (!email || !password || !isValidEmail(email)) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "INVALID_INPUT",
        message: "Email dan password wajib diisi dengan format yang benar.",
      },
    };
  }

  const serverAccounts = getServerConfiguredAccounts();
  const matchedAccount = serverAccounts.find((acc) => acc.email === email);

  if (!matchedAccount) {
    const adminEmail = getConfiguredAdminEmail();
    const csEmail = getConfiguredCsEmail();
    if (!isEnvAdminConfigured() && !getClaimedAdmin() && (email === adminEmail || email === csEmail)) {
      return {
        statusCode: 403,
        payload: {
          success: false,
          code: "SETUP_REQUIRED",
          message:
            "Akun Digital Solution & CS belum diaktifkan. Klik 'Atur Password Awal' untuk mengatur password kedua akun.",
        },
      };
    }

    if (email === csEmail && !isEnvCsConfigured() && !getClaimedCs()) {
      return {
        statusCode: 403,
        payload: {
          success: false,
          code: "CS_SETUP_REQUIRED",
          message:
            "Akun CS belum dikonfigurasi oleh Super Admin. Masuk sebagai Digital Solution untuk mengatur password CS di User Approval, atau atur PORTAL_CS_PASSWORD.",
        },
      };
    }

    return {
      statusCode: 404,
      payload: {
        success: false,
        code: "NOT_SERVER_ACCOUNT",
        message: "Email atau password salah.",
      },
    };
  }

  if (!matchedAccount.verifyPassword(password)) {
    return {
      statusCode: 401,
      payload: {
        success: false,
        code: "INVALID_CREDENTIALS",
        message: "Gagal Masuk: Email atau password yang Anda masukkan salah.",
      },
    };
  }

  if (!matchedAccount.allowedPortals.includes(portal)) {
    return {
      statusCode: 403,
      payload: {
        success: false,
        code: "PORTAL_FORBIDDEN",
        message:
          portal === "internal"
            ? "Akun ini hanya memiliki akses ke Customer Portal."
            : "Akun ini tidak memiliki akses ke Customer Portal.",
      },
    };
  }

  const nowStr = new Date().toISOString().replace("T", " ").substring(0, 16);
  const user: PortalUserPayload = {
    id: matchedAccount.id,
    email: matchedAccount.email,
    fullName: matchedAccount.fullName,
    role: matchedAccount.role,
    department: matchedAccount.department,
    status: "active",
    registeredAt: "2026-01-01 08:00",
    lastLoginAt: nowStr,
    authSource: "server",
  };

  const token = signSessionToken(user);
  if (res) {
    setPortalSessionCookie(res, token, req);
  }

  return {
    statusCode: 200,
    payload: {
      success: true,
      user,
      token,
      sessionSecretConfigured: isSessionSecretConfigured(),
    },
  };
}

export function getPortalSession(req: any) {
  const user = verifyPortalBearerToken(req);
  if (!user) {
    return {
      statusCode: 401,
      payload: {
        success: false,
        code: "UNAUTHORIZED",
        message: "Sesi tidak valid atau telah berakhir.",
      },
    };
  }
  return {
    statusCode: 200,
    payload: {
      success: true,
      user,
      sessionSecretConfigured: isSessionSecretConfigured(),
    },
  };
}

export function logoutPortalSession(req: any, res: any) {
  if (!isTrustedCookiePostOrigin(req)) {
    return {
      statusCode: 403,
      payload: {
        success: false,
        code: "FORBIDDEN_ORIGIN",
        message: "Permintaan logout ditolak.",
      },
    };
  }
  setPortalSessionCookie(res, null, req);
  return {
    statusCode: 200,
    payload: {
      success: true,
    },
  };
}
