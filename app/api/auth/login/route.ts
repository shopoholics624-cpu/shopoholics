import crypto from "crypto";
import net from "net";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, encryptSessionPayload } from "@/lib/auth";
import { mergeGuestCartIntoCustomerCart } from "@/lib/cart-store";
import { mergeGuestWishlistIntoCustomer } from "@/lib/wishlist-store";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILED_BY_EMAIL = 10;
const MAX_FAILED_BY_IP = 20;

function getWordPressBaseUrl() {
  const url =
    process.env.WOOCOMMERCE_URL ||
    process.env.NEXT_PUBLIC_WOOCOMMERCE_STORE_URL ||
    "https://wp.shopoholics.in";
  return url.replace(/\/+$/, "");
}

function getWordPressAuthSharedSecret(): string | null {
  const secret =
    process.env.WP_AUTH_SHARED_SECRET ||
    process.env.SHOPOHOLICS_AUTH_SHARED_SECRET ||
    "";
  const trimmed = secret.trim();
  if (!trimmed || trimmed.length < 32) {
    return null;
  }
  return trimmed;
}

/**
 * Extracts client IP safely without trusting spoofable client-prepended X-Forwarded-For values.
 * Prefers platform-verified headers (x-vercel-forwarded-for, x-real-ip, cf-connecting-ip).
 */
function getTrustedClientIp(request: NextRequest): string {
  const candidates = [
    request.headers.get("x-vercel-forwarded-for"),
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const first = raw.split(",")[0]?.trim() || "";
    if (isValidIpLiteral(first)) {
      return first;
    }
  }

  // Only fall back to the rightmost X-Forwarded-For hop (added by the nearest proxy)
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
    const rightmost = hops[hops.length - 1] || "";
    if (isValidIpLiteral(rightmost)) {
      return rightmost;
    }
  }

  return "unknown";
}

function isValidIpLiteral(ip: string): boolean {
  if (!ip || ip.length > 45) return false;
  return net.isIP(ip) !== 0;
}

function isFirestoreConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
  );
}

function rateLimitDocId(scope: string, identifier: string): string {
  const digest = crypto.createHash("sha256").update(`${scope}:${identifier}`).digest("hex");
  return `${scope}_${digest}`;
}

async function getAttemptCount(docId: string): Promise<number> {
  if (!isFirestoreConfigured()) {
    throw new Error("Persistent rate limiting store (Firestore) is not configured.");
  }

  const now = Date.now();
  const db = getDb();
  const snap = await db.collection("auth_rate_limits").doc(docId).get();
  if (!snap.exists) return 0;
  const data = snap.data();
  if (!data || typeof data.expiresAt !== "number" || now > data.expiresAt) {
    return 0;
  }
  return Number(data.count || 0);
}

async function incrementAttemptCount(docId: string): Promise<void> {
  if (!isFirestoreConfigured()) {
    throw new Error("Persistent rate limiting store (Firestore) is not configured.");
  }

  const now = Date.now();
  const db = getDb();
  const docRef = db.collection("auth_rate_limits").doc(docId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const data = snap.exists ? snap.data() : null;
    if (!data || typeof data.expiresAt !== "number" || now > data.expiresAt) {
      tx.set(docRef, { count: 1, expiresAt: now + RATE_LIMIT_WINDOW_MS, updatedAt: now });
    } else {
      tx.set(
        docRef,
        { count: Number(data.count || 0) + 1, expiresAt: data.expiresAt, updatedAt: now },
        { merge: true }
      );
    }
  });
}

async function clearAttemptCount(docId: string): Promise<void> {
  if (!isFirestoreConfigured()) return;
  try {
    const db = getDb();
    await db.collection("auth_rate_limits").doc(docId).delete();
  } catch {
    // Non-blocking cleanup
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === "string" ? body.email : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const rememberMe = Boolean(body?.rememberMe);

    // Input Validation
    if (!email.trim() || !password) {
      return NextResponse.json(
        { success: false, message: "Invalid email address or password." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const sharedSecret = getWordPressAuthSharedSecret();
    if (!sharedSecret) {
      console.error("[Login API Config Error]: WP_AUTH_SHARED_SECRET is missing or shorter than 32 characters.");
      return NextResponse.json(
        { success: false, message: "Unable to connect to the account service. Please try again." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const baseUrl = getWordPressBaseUrl();
    const cleanEmail = email.trim().toLowerCase();
    const clientIp = getTrustedClientIp(request);

    const emailLimitKey = rateLimitDocId("login_email", cleanEmail);
    const ipLimitKey = rateLimitDocId("login_ip", clientIp);

    // 1. Persistent Server-side Rate Limiting (fail closed if store unavailable)
    let emailAttempts = 0;
    let ipAttempts = 0;
    try {
      [emailAttempts, ipAttempts] = await Promise.all([
        getAttemptCount(emailLimitKey),
        getAttemptCount(ipLimitKey),
      ]);
    } catch (rlErr) {
      console.error("[Login RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Authentication service is temporarily unavailable. Please try again." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (emailAttempts >= MAX_FAILED_BY_EMAIL || ipAttempts >= MAX_FAILED_BY_IP) {
      return NextResponse.json(
        { success: false, message: "Too many login attempts. Please try again later." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Sign Server-to-Server Request with HMAC-SHA256 + Timestamp + Nonce
    const authEndpointUrl = `${baseUrl}/wp-json/shopoholics/v1/login`;
    const rawPayload = JSON.stringify({ email: cleanEmail, password });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString("hex");
    const signingString = `${timestamp}.${nonce}.${clientIp}.${rawPayload}`;
    const signature = crypto.createHmac("sha256", sharedSecret).update(signingString).digest("hex");

    let wpRes: Response;
    try {
      wpRes = await fetch(authEndpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopoholics-Timestamp": timestamp,
          "X-Shopoholics-Nonce": nonce,
          "X-Shopoholics-Client-IP": clientIp,
          "X-Shopoholics-Signature": signature,
        },
        body: rawPayload,
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
    } catch (netErr) {
      console.error("[Login API Network Error]:", netErr instanceof Error ? netErr.message : "Network error");
      return NextResponse.json(
        { success: false, message: "Unable to connect to the account service. Please try again." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // Handle Rate Limiting (HTTP 429)
    if (wpRes.status === 429) {
      return NextResponse.json(
        { success: false, message: "Too many login attempts. Please try again later." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    // Handle Service/Configuration Failures (HTTP 404 or 5xx)
    if (wpRes.status === 404 || wpRes.status >= 500) {
      return NextResponse.json(
        {
          success: false,
          message: "Unable to connect to the account service. Please try again.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // Handle Invalid Credentials / Unauthorized (HTTP 401/403)
    if (!wpRes.ok) {
      try {
        await Promise.all([
          incrementAttemptCount(emailLimitKey),
          incrementAttemptCount(ipLimitKey),
        ]);
      } catch (rlErr) {
        console.error("[Login RateLimit Write Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
        return NextResponse.json(
          { success: false, message: "Authentication service is temporarily unavailable. Please try again." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { success: false, message: "Invalid email address or password." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const authData = await wpRes.json().catch(() => null);

    if (!authData || !authData.success || !authData.customer_id) {
      try {
        await Promise.all([
          incrementAttemptCount(emailLimitKey),
          incrementAttemptCount(ipLimitKey),
        ]);
      } catch (rlErr) {
        console.error("[Login RateLimit Write Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
        return NextResponse.json(
          { success: false, message: "Authentication service is temporarily unavailable. Please try again." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { success: false, message: "Invalid email address or password." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // Successful Authentication -> clear email failure counter
    await clearAttemptCount(emailLimitKey);

    // Authenticated Customer Identity from WordPress
    const customerId = Number(authData.customer_id);
    const customerEmail = authData.email || cleanEmail;
    const firstName = authData.first_name || "Valued";
    const lastName = authData.last_name || "Customer";

    const displayName = authData.display_name || `${firstName} ${lastName}`.trim() || firstName;

    // Create Secure HTTP-Only Cookie Session
    const sessionToken = encryptSessionPayload({
      customerId,
      email: customerEmail,
      firstName,
      lastName,
      displayName,
      createdAt: Date.now(),
      rememberMe,
    });

    const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 7 * 24 * 60 * 60; // 30 days vs 7 days

    const cookieStore = await cookies();
    cookieStore.set(AUTH_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge,
      path: "/",
    });

    // Merge Guest Cart into Persistent Customer Cart File Store
    try {
      const guestSessionId = cookieStore.get("shopoholics_cart_session")?.value;
      const guestCartKey = guestSessionId ? `guest_${guestSessionId}` : "";
      const customerCartKey = `cust_${customerId}`;

      if (guestCartKey) {
        await mergeGuestCartIntoCustomerCart(guestCartKey, customerCartKey);
      }
    } catch (mergeErr) {
      console.warn("[Login Merge Cart Exception]:", mergeErr instanceof Error ? mergeErr.message : "unknown");
    }

    // Merge Guest Wishlist into Persistent Customer Wishlist File Store
    try {
      const guestWishlistSessionId = cookieStore.get("shopoholics_wishlist_session")?.value;
      const guestWishlistKey = guestWishlistSessionId ? `guest_${guestWishlistSessionId}` : "";
      const customerWishlistKey = `cust_${customerId}`;

      if (guestWishlistKey) {
        await mergeGuestWishlistIntoCustomer(guestWishlistKey, customerWishlistKey);
      }
    } catch (mergeWishlistErr) {
      console.warn("[Login Merge Wishlist Exception]:", mergeWishlistErr instanceof Error ? mergeWishlistErr.message : "unknown");
    }

    return NextResponse.json(
      {
        success: true,
        message: "Customer authenticated successfully.",
        customer: {
          id: customerId,
          email: customerEmail,
          firstName,
          lastName,
          displayName: authData.display_name || `${firstName} ${lastName}`.trim(),
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[Login API Error]:", error instanceof Error ? error.message : "Unexpected error");
    return NextResponse.json(
      { success: false, message: "Unable to connect to the account service. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
