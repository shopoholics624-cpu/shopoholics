import { cookies } from "next/headers";
import crypto from "crypto";
import { getDb } from "@/lib/firebase-admin";

export const AUTH_COOKIE_NAME = "shopoholics_customer_session";

export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const REMEMBER_ME_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes
const MIN_SESSION_SECRET_LENGTH = 32;

// Process-level derived key cache (re-derived automatically if SESSION_SECRET changes)
let cachedSecretDigest: string | null = null;
let cachedDerivedKey: Buffer | null = null;

// In-memory revocation stores (always active; backed by Firestore when configured)
const revokedTokenMap = new Map<string, number>();
const customerRevokedBeforeMap = new Map<number, number>();

function isFirestoreConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
  );
}

/**
 * Returns the dedicated server-side session secret.
 * Enforces mandatory SESSION_SECRET environment variable with minimum length in all environments.
 */
function getSessionSecret(): string {
  const secret = (process.env.SESSION_SECRET || "").trim();
  if (!secret || secret.length < MIN_SESSION_SECRET_LENGTH) {
    throw new Error(
      `[Auth] Missing or weak server-side environment variable: SESSION_SECRET (minimum ${MIN_SESSION_SECRET_LENGTH} characters required).`
    );
  }
  return secret;
}

/**
 * Derives a 256-bit AES-GCM encryption key using HKDF-SHA256 and caches it in memory per secret digest.
 */
function getDerivedEncryptionKey(): Buffer {
  const sessionSecret = getSessionSecret();
  const secretDigest = crypto.createHash("sha256").update(sessionSecret).digest("hex");

  if (cachedDerivedKey && cachedSecretDigest === secretDigest) {
    return cachedDerivedKey;
  }

  const derived = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(sessionSecret, "utf8"),
      Buffer.from("shopoholics-session-hkdf-salt-v2", "utf8"),
      Buffer.from("aes-256-gcm-session-encryption", "utf8"),
      32
    )
  );

  cachedSecretDigest = secretDigest;
  cachedDerivedKey = derived;
  return derived;
}

function getWooCredentials() {
  const url = process.env.WOOCOMMERCE_URL;
  const key = process.env.WOOCOMMERCE_CONSUMER_KEY;
  const secret = process.env.WOOCOMMERCE_CONSUMER_SECRET;

  if (!url || !key || !secret) return null;
  return {
    baseUrl: url.replace(/\/+$/, ""),
    authHeader: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
  };
}

export interface CustomerSessionPayload {
  customerId: number;
  email: string;
  firstName: string;
  lastName: string;
  displayName?: string;
  role?: string;
  createdAt: number;
  rememberMe?: boolean;
  expiresAt?: number;
  jti?: string;
}

function computeSessionTtlMs(rememberMe?: boolean): number {
  return rememberMe ? REMEMBER_ME_SESSION_TTL_MS : DEFAULT_SESSION_TTL_MS;
}

function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function decryptTokenRaw(sessionToken: string): CustomerSessionPayload | null {
  try {
    if (!sessionToken || typeof sessionToken !== "string" || sessionToken.length > 4096) {
      return null;
    }

    const parts = sessionToken.split(":");
    if (parts.length !== 3) return null;

    const [ivHex, authTagHex, encryptedText] = parts;
    if (
      !/^[0-9a-f]{24}$/i.test(ivHex) ||
      !/^[0-9a-f]{32}$/i.test(authTagHex) ||
      !/^[0-9a-f]+$/i.test(encryptedText)
    ) {
      return null;
    }

    const iv = Buffer.from(ivHex, "hex");
    const authTag = Buffer.from(authTagHex, "hex");
    const key = getDerivedEncryptionKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);

    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encryptedText, "hex", "utf8");
    decrypted += decipher.final("utf8");

    const payload = JSON.parse(decrypted) as CustomerSessionPayload;
    const customerId = Number(payload?.customerId);
    if (
      !payload ||
      !Number.isInteger(customerId) ||
      customerId <= 0 ||
      typeof payload.email !== "string" ||
      !payload.email.trim()
    ) {
      return null;
    }

    return {
      ...payload,
      customerId,
    };
  } catch {
    return null;
  }
}

/**
 * Encrypts customer session payload into an authenticated AES-256-GCM token with server-side expiry and jti.
 */
export function encryptSessionPayload(payload: CustomerSessionPayload): string {
  const customerId = Number(payload?.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0 || !payload?.email) {
    throw new Error("[Auth] Invalid session payload: customerId and email are required.");
  }

  const now = Date.now();
  const createdAt =
    typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt) && payload.createdAt > 0
      ? payload.createdAt
      : now;
  const rememberMe = Boolean(payload.rememberMe);
  const ttlMs = computeSessionTtlMs(rememberMe);
  const maxExpiresAt = createdAt + ttlMs;
  const expiresAt =
    typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt) && payload.expiresAt > 0
      ? Math.min(payload.expiresAt, maxExpiresAt)
      : maxExpiresAt;
  const jti =
    typeof payload.jti === "string" && payload.jti.trim()
      ? payload.jti.trim()
      : crypto.randomBytes(16).toString("hex");

  const normalizedPayload: CustomerSessionPayload = {
    ...payload,
    customerId,
    rememberMe,
    createdAt,
    expiresAt,
    jti,
  };

  const key = getDerivedEncryptionKey();
  const jsonStr = JSON.stringify(normalizedPayload);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);

  let encrypted = cipher.update(jsonStr, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");

  return `${iv.toString("hex")}:${authTag}:${encrypted}`;
}

/**
 * Decrypts and validates a customer session token, enforcing server-side expiration.
 */
export function decryptSessionPayload(sessionToken: string): CustomerSessionPayload | null {
  const payload = decryptTokenRaw(sessionToken);
  if (!payload) return null;

  const now = Date.now();
  if (
    typeof payload.createdAt !== "number" ||
    !Number.isFinite(payload.createdAt) ||
    payload.createdAt <= 0 ||
    payload.createdAt > now + MAX_CLOCK_SKEW_MS
  ) {
    return null;
  }

  const ttlMs = computeSessionTtlMs(Boolean(payload.rememberMe));
  const maxAllowedExpiry = payload.createdAt + ttlMs;
  const effectiveExpiresAt =
    typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt) && payload.expiresAt > 0
      ? Math.min(payload.expiresAt, maxAllowedExpiry)
      : maxAllowedExpiry;

  if (now >= effectiveExpiresAt) {
    return null;
  }

  return {
    ...payload,
    expiresAt: effectiveExpiresAt,
  };
}

/**
 * Revokes an individual session token server-side (used on logout).
 */
export async function revokeSessionToken(sessionToken?: string | null): Promise<void> {
  if (!sessionToken || typeof sessionToken !== "string") return;

  const payload = decryptTokenRaw(sessionToken);
  const tokenHash = hashSessionToken(sessionToken);
  const keysToRevoke = [tokenHash];
  if (payload?.jti) {
    keysToRevoke.push(`jti_${payload.jti}`);
  }

  const expiresAt =
    payload?.expiresAt && Number.isFinite(payload.expiresAt)
      ? payload.expiresAt
      : Date.now() + REMEMBER_ME_SESSION_TTL_MS;

  for (const key of keysToRevoke) {
    revokedTokenMap.set(key, expiresAt);
  }

  // Prune expired entries from in-memory map
  const now = Date.now();
  for (const [k, exp] of revokedTokenMap.entries()) {
    if (now >= exp) {
      revokedTokenMap.delete(k);
    }
  }

  if (!isFirestoreConfigured()) return;

  try {
    const db = getDb();
    await Promise.all(
      keysToRevoke.map((key) =>
        db.collection("revoked_sessions").doc(key).set({
          customerId: payload?.customerId || null,
          expiresAt,
          revokedAt: now,
        })
      )
    );
  } catch (err) {
    console.error("[Auth] Failed to persist revoked session token:", err instanceof Error ? err.message : "unknown");
  }
}

/**
 * Revokes all previously issued sessions for a customer (used on password change / security reset).
 * Returns the cutoff timestamp (sessions with createdAt <= revokedBefore are invalid).
 */
export async function revokeAllCustomerSessions(
  customerId: number,
  revokedAt = Date.now()
): Promise<number> {
  const numericId = Number(customerId);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error("[Auth] Invalid customerId for session revocation.");
  }

  const prev = customerRevokedBeforeMap.get(numericId) || 0;
  const revokedBefore = Math.max(prev, revokedAt);
  customerRevokedBeforeMap.set(numericId, revokedBefore);

  if (isFirestoreConfigured()) {
    try {
      const db = getDb();
      const docRef = db.collection("customer_session_security").doc(`cust_${numericId}`);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(docRef);
        const existing = snap.exists ? Number(snap.data()?.revokedBefore || 0) : 0;
        const nextCutoff = Math.max(existing, revokedBefore);
        customerRevokedBeforeMap.set(numericId, nextCutoff);
        tx.set(
          docRef,
          {
            customerId: numericId,
            revokedBefore: nextCutoff,
            updatedAt: Date.now(),
          },
          { merge: true }
        );
      });
    } catch (err) {
      console.error("[Auth] Failed to persist customer session revocation:", err instanceof Error ? err.message : "unknown");
    }
  }

  return customerRevokedBeforeMap.get(numericId) || revokedBefore;
}

/**
 * Checks whether a valid decrypted session token has been revoked by logout or password change.
 */
export async function isSessionRevoked(
  payload: CustomerSessionPayload,
  rawToken?: string
): Promise<boolean> {
  const now = Date.now();
  const keysToCheck: string[] = [];
  if (rawToken) keysToCheck.push(hashSessionToken(rawToken));
  if (payload.jti) keysToCheck.push(`jti_${payload.jti}`);

  // 1. Fast in-memory checks
  for (const key of keysToCheck) {
    const exp = revokedTokenMap.get(key);
    if (exp !== undefined) {
      if (now < exp) return true;
      revokedTokenMap.delete(key);
    }
  }

  const memCutoff = customerRevokedBeforeMap.get(payload.customerId);
  if (memCutoff !== undefined && payload.createdAt <= memCutoff) {
    return true;
  }

  // 2. Persistent Firestore checks (across serverless instances)
  if (!isFirestoreConfigured()) {
    return false;
  }

  try {
    const db = getDb();
    const tokenChecks = keysToCheck.map((key) =>
      db.collection("revoked_sessions").doc(key).get()
    );
    const securityCheck = db
      .collection("customer_session_security")
      .doc(`cust_${payload.customerId}`)
      .get();

    const [securitySnap, ...tokenSnaps] = await Promise.all([securityCheck, ...tokenChecks]);

    for (let i = 0; i < tokenSnaps.length; i++) {
      if (tokenSnaps[i].exists) {
        const exp = Number(tokenSnaps[i].data()?.expiresAt || now + 60_000);
        revokedTokenMap.set(keysToCheck[i], exp);
        return true;
      }
    }

    if (securitySnap.exists) {
      const revokedBefore = Number(securitySnap.data()?.revokedBefore || 0);
      if (revokedBefore > 0) {
        customerRevokedBeforeMap.set(payload.customerId, revokedBefore);
        if (payload.createdAt <= revokedBefore) {
          return true;
        }
      }
    }
  } catch (err) {
    console.error("[Auth] Session revocation lookup failed:", err instanceof Error ? err.message : "unknown");
    // Fail closed if revocation state cannot be verified
    return true;
  }

  return false;
}

/**
 * Reads and returns the current authenticated customer session from HTTP-Only cookie,
 * enforcing cryptographic authenticity, server-side expiration, and server-side revocation.
 */
export async function getAuthenticatedCustomerSession(): Promise<CustomerSessionPayload | null> {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get(AUTH_COOKIE_NAME)?.value;
    if (!token) return null;

    const payload = decryptSessionPayload(token);
    if (!payload) return null;

    const revoked = await isSessionRevoked(payload, token);
    if (revoked) return null;

    return payload;
  } catch {
    return null;
  }
}

/**
 * Server-side verification that the authenticated user possesses the WordPress `administrator` role.
 */
export async function verifyIsAdministrator(customerId: number): Promise<boolean> {
  if (!customerId) return false;
  const credentials = getWooCredentials();
  if (!credentials) return false;

  try {
    const res = await fetch(`${credentials.baseUrl}/wp-json/wc/v3/customers/${customerId}`, {
      headers: { Authorization: credentials.authHeader },
      cache: "no-store",
    });

    if (!res.ok) return false;
    const customer = await res.json();

    const role = (customer.role || "").toLowerCase();
    const roles = Array.isArray(customer.roles) ? customer.roles.map((r: string) => r.toLowerCase()) : [];

    return role === "administrator" || roles.includes("administrator");
  } catch (err) {
    console.error("[Auth] verifyIsAdministrator error:", err);
    return false;
  }
}

/**
 * Validates and returns the authenticated administrator session. Returns null if not logged in or unauthorized.
 */
export async function getAuthenticatedAdminSession(): Promise<CustomerSessionPayload | null> {
  const session = await getAuthenticatedCustomerSession();
  if (!session || !session.customerId) return null;

  const isAdmin = await verifyIsAdministrator(session.customerId);
  if (!isAdmin) return null;

  return session;
}
