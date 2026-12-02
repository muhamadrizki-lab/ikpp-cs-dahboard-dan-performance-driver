import { UserAccount, UserRole, UserStatus } from "../types";
import { syncUserToFirestore } from "./firebaseStore";

const STORAGE_KEY = "pancaran_users_db_v2";
const LEGACY_STORAGE_KEY = "pancaran_users_db_v1";

export type PortalKind = "customer" | "internal" | "partner";

const DEFAULT_USERS: UserAccount[] = [
  {
    id: "user-customer-1",
    email: "customer@example.com",
    passwordHash: "",
    fullName: "Indah Kiat Pulp & Paper (IKPP)",
    role: "Management Executive",
    department: "VIP Customer Account",
    status: "active",
    registeredAt: "2026-01-01 08:00",
    lastLoginAt: "2026-08-02 00:00",
  },
  {
    id: "user-super-admin-1",
    email: "digital.solution@pancaran-logistic.id",
    passwordHash: "",
    fullName: "Digital Solution",
    role: "Super Admin",
    department: "IT & Digital Transformation",
    status: "active",
    registeredAt: "2026-01-01 08:00",
    lastLoginAt: "2026-08-02 00:00",
  },
  {
    id: "user-cs-internal-1",
    email: "cs@pancaran-logistic.id",
    passwordHash: "",
    fullName: "Customer Service Internal",
    role: "Internal CS",
    department: "Customer Service & Helpdesk",
    status: "active",
    registeredAt: "2026-01-05 09:30",
    lastLoginAt: "2026-08-01 16:45",
  },
  {
    id: "user-pending-1",
    email: "budi.operations@pancaran-logistic.id",
    passwordHash: "",
    fullName: "Budi Santoso",
    role: "Operations Staff",
    department: "Fleet Operations",
    status: "pending",
    registeredAt: "2026-08-01 14:20",
  },
  {
    id: "user-pending-2",
    email: "sarah.dispatcher@pancaran-logistic.id",
    passwordHash: "",
    fullName: "Sarah Lestari",
    role: "Fleet Dispatcher",
    department: "Dispatch & Routing",
    status: "pending",
    registeredAt: "2026-08-01 17:10",
  },
  {
    id: "user-inactive-1",
    email: "vendor.ex@pancaran-logistic.id",
    passwordHash: "",
    fullName: "Ex Vendor User",
    role: "Fleet Dispatcher",
    department: "External Logistics",
    status: "inactive",
    registeredAt: "2026-02-10 11:00",
  },
];

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualHex(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  let diff = 0;
  for (let i = 0; i < aHex.length; i++) {
    diff |= aHex.charCodeAt(i) ^ bHex.charCodeAt(i);
  }
  return diff === 0;
}

export async function hashPassword(password: string): Promise<string> {
  if (typeof window === "undefined" || !window.crypto?.subtle) {
    throw new Error("Browser Web Crypto API diperlukan untuk enkripsi password.");
  }
  const salt = new Uint8Array(16);
  window.crypto.getRandomValues(salt);
  const iterations = 100_000;
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derivedBits = await window.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  const hashHex = bytesToHex(new Uint8Array(derivedBits));
  return `pbkdf2$${iterations}$${bytesToHex(salt)}$${hashHex}`;
}

async function verifyPasswordHash(password: string, storedHash?: string): Promise<boolean> {
  if (!password || !storedHash) return false;
  if (!storedHash.startsWith("pbkdf2$")) {
    return false;
  }
  if (typeof window === "undefined" || !window.crypto?.subtle) return false;

  const parts = storedHash.split("$");
  if (parts.length !== 4) return false;
  const iterations = parseInt(parts[1], 10);
  const saltHex = parts[2];
  const expectedHex = parts[3];
  if (!Number.isFinite(iterations) || iterations < 10_000 || !saltHex || !expectedHex) {
    return false;
  }

  const saltBytes = hexToBytes(saltHex);
  const saltBuffer = saltBytes.buffer.slice(
    saltBytes.byteOffset,
    saltBytes.byteOffset + saltBytes.byteLength
  ) as ArrayBuffer;
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derivedBits = await window.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: saltBuffer,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  const actualHex = bytesToHex(new Uint8Array(derivedBits));
  return timingSafeEqualHex(actualHex, expectedHex);
}

export function sanitizeUserForSession(user: UserAccount): UserAccount {
  const { passwordHash: _omit, ...safeUser } = user;
  return safeUser;
}

export function getUsers(): UserAccount[] {
  if (typeof window === "undefined") return DEFAULT_USERS;
  try {
    // Migrate/remove legacy v1 plaintext DB if present
    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacyRaw) {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }

    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_USERS));
      return DEFAULT_USERS;
    }
    const parsed = JSON.parse(raw) as UserAccount[];
    let changed = false;

    const updated: UserAccount[] = (Array.isArray(parsed) ? parsed : []).map((u) => {
      if (u.passwordHash && !u.passwordHash.startsWith("pbkdf2$")) {
        changed = true;
        return { ...u, passwordHash: "" };
      }
      return u;
    });

    const ensureDefault = (emailTarget: string, prepend: boolean) => {
      const def = DEFAULT_USERS.find((u) => u.email.toLowerCase() === emailTarget);
      if (def && !updated.some((u) => u.email.toLowerCase() === emailTarget)) {
        if (prepend) updated.unshift(def);
        else updated.push(def);
        changed = true;
      }
    };

    ensureDefault("digital.solution@pancaran-logistic.id", true);
    ensureDefault("cs@pancaran-logistic.id", false);
    ensureDefault("customer@example.com", true);

    if (changed) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    }
    return updated;
  } catch (err) {
    console.error("Error reading users DB:", err);
    return DEFAULT_USERS;
  }
}

export function saveUsers(users: UserAccount[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(users));
    for (const u of users) {
      void syncUserToFirestore(u);
    }
  } catch (err) {
    console.error("Error saving users DB:", err);
  }
}

function upsertUserMetadata(user: UserAccount): void {
  const users = getUsers();
  const cleanEmail = user.email.trim().toLowerCase();
  const idx = users.findIndex((u) => u.email.trim().toLowerCase() === cleanEmail);
  if (idx >= 0) {
    const existing = users[idx];
    users[idx] = {
      ...existing,
      fullName: user.fullName || existing.fullName,
      role: user.role || existing.role,
      department: user.department || existing.department,
      status: user.status,
      lastLoginAt: user.lastLoginAt || existing.lastLoginAt,
    };
  } else {
    users.unshift({
      ...sanitizeUserForSession(user),
      passwordHash: "",
    });
  }
  saveUsers(users);
}

export function isDigitalSolutionUser(user?: UserAccount | null): boolean {
  if (!user || user.status !== "active") return false;
  const email = (user.email || "").toLowerCase().trim();
  const role = (user.role || "").toLowerCase().trim();
  return role === "super admin" || email === "digital.solution@pancaran-logistic.id";
}

export function isCsUser(user?: UserAccount | null): boolean {
  if (!user || user.status !== "active") return false;
  const email = (user.email || "").toLowerCase().trim();
  const role = (user.role || "").toLowerCase().trim();
  const dept = (user.department || "").toLowerCase().trim();
  return (
    role === "internal cs" ||
    email === "cs@pancaran-logistic.id" ||
    email === "customer@example.com" ||
    dept === "vip customer account" ||
    dept.startsWith("customer service")
  );
}

export function isAuthorizedDashboardUser(user?: UserAccount | null): boolean {
  return Boolean(user && user.status === "active" && user.role !== "Guest");
}

export interface PortalAuthStatusResponse {
  success: boolean;
  envAdminConfigured: boolean;
  envCsConfigured?: boolean;
  sessionSecretConfigured?: boolean;
  adminClaimed: boolean;
  csClaimed?: boolean;
  needsFirstRunSetup: boolean;
  needsCsSetup?: boolean;
  adminEmailHint: string;
  csEmailHint?: string;
}

export async function fetchPortalAuthStatus(): Promise<PortalAuthStatusResponse | null> {
  try {
    const res = await fetch("/api/auth/status", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as PortalAuthStatusResponse;
  } catch {
    return null;
  }
}

const ACTIVE_SESSION_STORAGE_KEY = "pancaran_active_session_v2";
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;

export interface PersistedPortalSession {
  user: UserAccount;
  token: string | null;
  sessionSecretConfigured: boolean;
  expiresAt: number;
}

export function saveActivePortalSession(
  user: UserAccount,
  token?: string | null,
  sessionSecretConfigured?: boolean
): void {
  if (typeof window === "undefined") return;
  const payload: PersistedPortalSession = {
    user: sanitizeUserForSession(user),
    token: typeof token === "string" && token ? token : null,
    sessionSecretConfigured: Boolean(sessionSecretConfigured),
    expiresAt: Date.now() + SESSION_DURATION_MS,
  };
  const serialized = JSON.stringify(payload);
  try {
    localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage quota errors
  }
  try {
    sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, serialized);
  } catch {
    // Ignore storage quota errors
  }
}

export function readActivePortalSession(): PersistedPortalSession | null {
  if (typeof window === "undefined") return null;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (!raw) {
    try {
      raw = sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as PersistedPortalSession;
    if (
      !parsed ||
      !parsed.user ||
      typeof parsed.expiresAt !== "number" ||
      Date.now() > parsed.expiresAt
    ) {
      clearActivePortalSession();
      return null;
    }

    const safeUser = sanitizeUserForSession(parsed.user);
    if (!isAuthorizedDashboardUser(safeUser)) {
      clearActivePortalSession();
      return null;
    }

    // Ensure account was not deactivated locally by Super Admin
    const users = getUsers();
    const match = users.find(
      (u) => u.email.trim().toLowerCase() === (safeUser.email || "").trim().toLowerCase()
    );
    if (match && match.status !== "active") {
      clearActivePortalSession();
      return null;
    }

    return {
      user: safeUser,
      token: typeof parsed.token === "string" && parsed.token ? parsed.token : null,
      sessionSecretConfigured: Boolean(parsed.sessionSecretConfigured),
      expiresAt: parsed.expiresAt,
    };
  } catch {
    clearActivePortalSession();
    return null;
  }
}

export function clearActivePortalSession(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  try {
    sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export async function fetchCurrentPortalSession(tokenOverride?: string | null): Promise<{
  authenticated: boolean;
  user?: UserAccount;
  token?: string | null;
  sessionSecretConfigured?: boolean;
}> {
  const stored = readActivePortalSession();
  const bearerToken = tokenOverride || stored?.token || null;

  try {
    const headers: Record<string, string> = {};
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }
    const res = await fetch("/api/auth/session", {
      credentials: "include",
      headers,
      cache: "no-store",
    });
    if (!res.ok) {
      return { authenticated: false };
    }
    const json = await res.json().catch(() => null);
    if (!json?.success || !json?.user) {
      return { authenticated: false };
    }
    const safeUser = sanitizeUserForSession(json.user as UserAccount);
    upsertUserMetadata(safeUser);
    return {
      authenticated: true,
      user: safeUser,
      token: bearerToken,
      sessionSecretConfigured: Boolean(json.sessionSecretConfigured),
    };
  } catch {
    return { authenticated: false };
  }
}

export async function logoutPortalAccount(): Promise<void> {
  clearActivePortalSession();
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
      cache: "no-store",
    });
  } catch {
    // Ignore network errors on logout
  }
}

export async function claimInitialAdminAccount(data: {
  email: string;
  password: string;
  fullName?: string;
  activateCs?: boolean;
  csEmail?: string;
  csPassword?: string;
  portal?: PortalKind;
}): Promise<{
  success: boolean;
  user?: UserAccount;
  token?: string;
  sessionSecretConfigured?: boolean;
  message?: string;
}> {
  try {
    const res = await fetch("/api/auth/claim-admin", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      cache: "no-store",
      body: JSON.stringify(data),
    });
    const json = await res.json();
    if (!res.ok || !json?.success || !json?.user) {
      return {
        success: false,
        message: json?.message || "Gagal melakukan setup admin awal.",
      };
    }
    const safeUser = sanitizeUserForSession(json.user as UserAccount);
    upsertUserMetadata(safeUser);

    // Store salted PBKDF2 hashes locally as backup across serverless cold instances
    try {
      const users = getUsers();
      const adminEmailClean = data.email.trim().toLowerCase();
      const adminHash = await hashPassword(data.password);
      const csEmailClean = (data.csEmail || "cs@pancaran-logistic.id").trim().toLowerCase();
      const csSecret = data.activateCs !== false ? data.csPassword || data.password : "";
      const csHash = csSecret ? await hashPassword(csSecret) : "";

      const updatedUsers = users.map((u) => {
        const uEmail = u.email.trim().toLowerCase();
        if (uEmail === adminEmailClean) {
          return { ...u, status: "active" as UserStatus, passwordHash: adminHash };
        }
        if (csHash && uEmail === csEmailClean) {
          return { ...u, status: "active" as UserStatus, passwordHash: csHash };
        }
        return u;
      });
      saveUsers(updatedUsers);
    } catch {
      // Ignore WebCrypto/localStorage fallback errors
    }

    return {
      success: true,
      user: safeUser,
      token: typeof json.token === "string" ? json.token : undefined,
      sessionSecretConfigured: Boolean(json.sessionSecretConfigured),
    };
  } catch {
    return {
      success: false,
      message: "Tidak dapat terhubung ke server autentikasi.",
    };
  }
}

export async function syncServerUserPassword(
  token: string | null | undefined,
  data: {
    id?: string;
    email: string;
    password: string;
    fullName?: string;
    role?: UserRole;
    department?: string;
  }
): Promise<{ success: boolean; message?: string }> {
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch("/api/auth/manage-user", {
      method: "POST",
      credentials: "include",
      headers,
      cache: "no-store",
      body: JSON.stringify(data),
    });
    const json = await res.json().catch(() => null);
    return {
      success: Boolean(res.ok && json?.success),
      message: json?.message,
    };
  } catch {
    return { success: false };
  }
}

function isEmailValid(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function authenticateUser(
  email: string,
  password: string,
  portal: PortalKind = "internal"
): Promise<{
  success: boolean;
  user?: UserAccount;
  token?: string;
  sessionSecretConfigured?: boolean;
  code?: string;
  message?: string;
}> {
  const cleanEmail = email.trim().toLowerCase();

  if (portal === "partner") {
    return {
      success: false,
      message: "Partner Portal sedang dinonaktifkan.",
    };
  }

  if (!cleanEmail || !isEmailValid(cleanEmail) || !password) {
    return {
      success: false,
      message: "Harap masukkan email dan password yang valid.",
    };
  }

  // 1. Verify against server-side configured / claimed credentials first
  let serverCode: string | undefined;
  let serverMessage: string | undefined;
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      cache: "no-store",
      body: JSON.stringify({ email: cleanEmail, password, portal }),
    });
    const json = await res.json().catch(() => null);

    if (res.ok && json?.success && json?.user) {
      const safeUser = sanitizeUserForSession(json.user as UserAccount);
      upsertUserMetadata(safeUser);
      return {
        success: true,
        user: safeUser,
        token: typeof json.token === "string" ? json.token : undefined,
        sessionSecretConfigured: Boolean(json.sessionSecretConfigured),
      };
    }

    serverCode = typeof json?.code === "string" ? json.code : undefined;
    serverMessage = typeof json?.message === "string" ? json.message : undefined;

    // Never fall through if server actively rejected credentials, portal access, or input
    if (
      serverCode &&
      serverCode !== "NOT_SERVER_ACCOUNT" &&
      serverCode !== "SETUP_REQUIRED" &&
      serverCode !== "CS_SETUP_REQUIRED"
    ) {
      return {
        success: false,
        code: serverCode,
        message: serverMessage || "Gagal Masuk: Email atau password yang Anda masukkan salah.",
      };
    }
  } catch {
    // Network unreachable; continue to local hashed directory check if applicable
  }

  // 2. Verify against UserApprovalPage-managed or Setup-claimed local PBKDF2 hashed accounts
  const users = getUsers();
  const found = users.find((u) => u.email.trim().toLowerCase() === cleanEmail);

  if (!found) {
    return {
      success: false,
      code: serverCode,
      message: serverMessage || "Gagal Masuk: Email atau password salah.",
    };
  }

  if (!found.passwordHash) {
    if (serverCode === "SETUP_REQUIRED" || serverCode === "CS_SETUP_REQUIRED") {
      return {
        success: false,
        code: serverCode,
        message:
          serverMessage ||
          "Akun Digital Solution & CS belum diaktifkan. Klik 'Atur Password Awal' untuk mengatur password.",
      };
    }
    return {
      success: false,
      message: "Gagal Masuk: Email atau password salah, atau password akun belum diatur oleh Super Admin.",
    };
  }

  const passwordValid = await verifyPasswordHash(password, found.passwordHash);
  if (!passwordValid) {
    return {
      success: false,
      message: "Gagal Masuk: Email atau password yang Anda masukkan salah.",
    };
  }

  if (found.status === "pending") {
    return {
      success: false,
      message: "Akun Anda masih menunggu persetujuan (Pending Approval) dari Super Admin.",
    };
  }

  if (found.status !== "active") {
    return {
      success: false,
      message: "Akun Anda berstatus Non-Aktif dan tidak dapat digunakan untuk masuk.",
    };
  }

  const isVipCustomer = (found.department || "").trim().toLowerCase() === "vip customer account";
  if (portal === "internal" && isVipCustomer) {
    return {
      success: false,
      message: "Akun Customer hanya dapat masuk melalui Customer Portal.",
    };
  }
  if (
    portal === "customer" &&
    !isVipCustomer &&
    found.role !== "Internal CS" &&
    found.role !== "Super Admin"
  ) {
    return {
      success: false,
      message: "Akun Internal Staff hanya dapat masuk melalui Internal Portal.",
    };
  }

  const nowStr = new Date().toLocaleString("id-ID", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

  const updatedUsers = users.map((u) =>
    u.id === found.id ? { ...u, lastLoginAt: nowStr } : u
  );
  saveUsers(updatedUsers);

  return {
    success: true,
    user: sanitizeUserForSession({ ...found, lastLoginAt: nowStr }),
  };
}

export async function registerUser(data: {
  email: string;
  password: string;
  fullName: string;
  role: Exclude<UserRole, "Super Admin">;
  department?: string;
}): Promise<{ success: boolean; user?: UserAccount; message?: string }> {
  const cleanEmail = data.email.trim().toLowerCase();
  if (!isEmailValid(cleanEmail)) {
    return {
      success: false,
      message: "Format email tidak valid.",
    };
  }
  if (!data.password || data.password.length < 8) {
    return {
      success: false,
      message: "Password minimal harus 8 karakter.",
    };
  }

  const users = getUsers();
  if (users.some((u) => u.email.trim().toLowerCase() === cleanEmail)) {
    return {
      success: false,
      message: "Email sudah terdaftar. Silakan gunakan email lain atau tunggu persetujuan admin.",
    };
  }

  const hashed = await hashPassword(data.password);
  const nowStr = new Date().toISOString().replace("T", " ").substring(0, 16);
  const newUser: UserAccount = {
    id: `user-${Date.now()}`,
    email: cleanEmail,
    passwordHash: hashed,
    fullName: data.fullName.trim(),
    role: data.role,
    department: data.department || data.role,
    status: "pending",
    registeredAt: nowStr,
  };

  saveUsers([newUser, ...users]);

  return {
    success: true,
    user: sanitizeUserForSession(newUser),
    message:
      "Pendaftaran berhasil! Akun Anda berada dalam status 'Pending Approval'. Super Admin akan meninjau sebelum akun dapat digunakan.",
  };
}

export function updateUserStatus(userId: string, newStatus: UserStatus): UserAccount[] {
  const users = getUsers();
  const updated = users.map((u) => (u.id === userId ? { ...u, status: newStatus } : u));
  saveUsers(updated);
  return updated;
}

export async function updateUserPassword(userId: string, newPassword: string): Promise<UserAccount[]> {
  if (!newPassword || newPassword.length < 8) {
    throw new Error("Password minimal harus 8 karakter.");
  }
  const hashed = await hashPassword(newPassword);
  const users = getUsers();
  const updated = users.map((u) => (u.id === userId ? { ...u, passwordHash: hashed } : u));
  saveUsers(updated);
  return updated;
}

export function deleteUser(userId: string): UserAccount[] {
  const users = getUsers();
  const updated = users.filter((u) => u.id !== userId);
  saveUsers(updated);
  return updated;
}

export async function addUserDirect(
  user: Omit<UserAccount, "passwordHash"> & { password: string }
): Promise<UserAccount[]> {
  if (!user.password || user.password.length < 8) {
    throw new Error("Password minimal harus 8 karakter.");
  }
  const hashed = await hashPassword(user.password);
  const users = getUsers();
  const { password: _omit, ...rest } = user;
  const newUser: UserAccount = {
    ...rest,
    email: rest.email.trim().toLowerCase(),
    passwordHash: hashed,
  };
  const updated = [newUser, ...users];
  saveUsers(updated);
  return updated;
}
