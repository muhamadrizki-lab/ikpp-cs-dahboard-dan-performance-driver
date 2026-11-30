import crypto from "crypto";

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

interface ClaimedAdminRecord {
  email: string;
  fullName: string;
  department: string;
  passwordHash: string;
  claimedAt: string;
}

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const g = globalThis as any;

function getSessionSecret(): Buffer {
  const envSecret = (process.env.PORTAL_SESSION_SECRET || "").trim();
  if (envSecret) {
    return crypto.createHash("sha256").update(envSecret).digest();
  }
  if (!g.__pancaranPortalSessionSecret) {
    g.__pancaranPortalSessionSecret = crypto.randomBytes(32);
  }
  return g.__pancaranPortalSessionSecret;
}

function getClaimedAdmin(): ClaimedAdminRecord | null {
  return g.__pancaranClaimedAdmin || null;
}

function setClaimedAdmin(record: ClaimedAdminRecord): void {
  g.__pancaranClaimedAdmin = record;
}

export function isEnvAdminConfigured(): boolean {
  return Boolean((process.env.PORTAL_ADMIN_PASSWORD || "").trim());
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
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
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
  const claimed = getClaimedAdmin();
  const adminEmail = (
    process.env.PORTAL_ADMIN_EMAIL ||
    claimed?.email ||
    "digital.solution@pancaran-logistic.id"
  )
    .trim()
    .toLowerCase();

  return {
    statusCode: 200,
    payload: {
      success: true,
      envAdminConfigured,
      adminClaimed: Boolean(claimed),
      needsFirstRunSetup: !envAdminConfigured && !claimed,
      adminEmailHint: adminEmail,
    },
  };
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function claimInitialAdmin(params: Record<string, any>) {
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

  if (!rawEmail || !isValidEmail(rawEmail)) {
    return {
      statusCode: 400,
      payload: {
        success: false,
        code: "INVALID_EMAIL",
        message: "Masukkan alamat email yang valid.",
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

  const fullName = rawName || "Digital Solution";
  const claimedAt = new Date().toISOString().replace("T", " ").substring(0, 16);
  const record: ClaimedAdminRecord = {
    email: rawEmail,
    fullName,
    department: "IT & Digital Transformation",
    passwordHash: hashScryptPassword(rawPassword),
    claimedAt,
  };
  setClaimedAdmin(record);

  const user: PortalUserPayload = {
    id: "user-super-admin-server",
    email: record.email,
    fullName: record.fullName,
    role: "Super Admin",
    department: record.department,
    status: "active",
    registeredAt: claimedAt,
    lastLoginAt: claimedAt,
    authSource: "server",
  };

  return {
    statusCode: 201,
    payload: {
      success: true,
      user,
      token: signSessionToken(user),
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
        id: "user-super-admin-server",
        email: claimed.email,
        fullName: claimed.fullName,
        role: "Super Admin",
        department: claimed.department,
        allowedPortals: ["internal", "customer"],
        verifyPassword: (candidate: string) => verifyScryptPassword(candidate, claimed.passwordHash),
      });
    }
  }

  // 2. Internal CS account (if configured via process.env)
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

  return accounts;
}

export function loginPortalUser(params: Record<string, any>) {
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

  return {
    statusCode: 200,
    payload: {
      success: true,
      user,
      token: signSessionToken(user),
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
    },
  };
}
