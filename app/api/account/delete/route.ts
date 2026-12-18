import crypto from "crypto";
import net from "net";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  AUTH_COOKIE_NAME,
  getAuthenticatedCustomerSession,
  revokeAllCustomerSessions,
} from "@/lib/auth";
import { getWooCustomerById, deleteWooCustomer } from "@/lib/woocommerce";
import { deleteCartFile } from "@/lib/cart-store";
import { deleteWishlistFile } from "@/lib/wishlist-store";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_DELETE_ATTEMPTS_PER_USER = 3;
const MAX_DELETE_ATTEMPTS_PER_IP = 5;

function getWordPressBaseUrl(): string {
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

function getTrustedClientIp(request: NextRequest): string {
  const candidates = [
    request.headers.get("x-vercel-forwarded-for"),
    request.headers.get("cf-connecting-ip"),
    request.headers.get("x-real-ip"),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const first = raw.split(",")[0]?.trim() || "";
    if (first && net.isIP(first) !== 0) {
      return first;
    }
  }

  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff.split(",").map((h) => h.trim()).filter(Boolean);
    const rightmost = hops[hops.length - 1] || "";
    if (rightmost && net.isIP(rightmost) !== 0) {
      return rightmost;
    }
  }

  return "unknown";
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

async function consumePersistentRateLimit(
  docId: string,
  maxAttempts: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (!isFirestoreConfigured()) {
    throw new Error("Persistent rate limiting store (Firestore) is not configured.");
  }

  const now = Date.now();
  const db = getDb();
  const docRef = db.collection("auth_rate_limits").doc(docId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const data = snap.exists ? snap.data() : null;

    if (!data || typeof data.expiresAt !== "number" || now > data.expiresAt) {
      tx.set(docRef, {
        count: 1,
        expiresAt: now + RATE_LIMIT_WINDOW_MS,
        updatedAt: now,
      });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    const currentCount = Number(data.count || 0);
    if (currentCount >= maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((data.expiresAt - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    tx.set(
      docRef,
      {
        count: currentCount + 1,
        expiresAt: data.expiresAt,
        updatedAt: now,
      },
      { merge: true }
    );
    return { allowed: true, retryAfterSeconds: 0 };
  });
}

/**
 * POST /api/account/delete - Permanently delete customer account and associated personal data
 */
export async function POST(request: NextRequest) {
  try {
    const clientIp = getTrustedClientIp(request);

    // 1. Persistent IP Rate Limiting Check (fail closed)
    try {
      const ipCheck = await consumePersistentRateLimit(
        rateLimitDocId("delete_ip", clientIp),
        MAX_DELETE_ATTEMPTS_PER_IP
      );
      if (!ipCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many account deletion attempts. Please try again later." },
          {
            status: 429,
            headers: {
              ...NO_STORE_HEADERS,
              "Retry-After": String(ipCheck.retryAfterSeconds),
            },
          }
        );
      }
    } catch (rlErr) {
      console.error("[Account Delete IP RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Account service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Verify Authenticated Customer Session
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId || !session.email) {
      return NextResponse.json(
        { success: false, message: "Authentication required to perform account deletion." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // STRICT CUSTOMER IDENTITY SAFETY: Use session.customerId exclusively.
    // NEVER accept or trust customerId from request body or URL parameters.
    const authenticatedCustomerId = Number(session.customerId);

    // 3. Per-user Persistent Rate Limiting Check
    try {
      const userCheck = await consumePersistentRateLimit(
        rateLimitDocId("delete_user", String(authenticatedCustomerId)),
        MAX_DELETE_ATTEMPTS_PER_USER
      );
      if (!userCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many account deletion attempts. Please try again later." },
          {
            status: 429,
            headers: {
              ...NO_STORE_HEADERS,
              "Retry-After": String(userCheck.retryAfterSeconds),
            },
          }
        );
      }
    } catch (rlErr) {
      console.error("[Account Delete User RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Account service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 4. Require Current Password Confirmation in Request Body
    const body = await request.json().catch(() => null);
    const currentPassword =
      typeof body?.currentPassword === "string"
        ? body.currentPassword
        : typeof body?.password === "string"
          ? body.password
          : "";

    if (!currentPassword) {
      return NextResponse.json(
        { success: false, message: "Current password is required to permanently delete your account." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const sharedSecret = getWordPressAuthSharedSecret();
    if (!sharedSecret) {
      console.error("[Account Delete Config Error]: WP_AUTH_SHARED_SECRET is missing or shorter than 32 characters.");
      return NextResponse.json(
        { success: false, message: "Unable to verify account credentials. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Verify Customer Existence & Role Protection in WooCommerce before verification/deletion
    const wooCustomer = await getWooCustomerById(authenticatedCustomerId);
    if (wooCustomer) {
      const userRole = (wooCustomer.role || "").toLowerCase();
      const privilegedRoles = ["administrator", "editor", "author", "shop_manager", "contributor"];
      if (privilegedRoles.includes(userRole)) {
        return NextResponse.json(
          {
            success: false,
            message: "Privileged administrator/manager accounts cannot be deleted via customer self-service.",
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
    }

    // 6. Re-authenticate Current Password against WordPress Login Endpoint (fail closed)
    const baseUrl = getWordPressBaseUrl();
    const authEndpointUrl = `${baseUrl}/wp-json/shopoholics/v1/login`;
    const verifyEmail = (wooCustomer?.email || session.email).trim().toLowerCase();
    const rawPayload = JSON.stringify({ email: verifyEmail, password: currentPassword });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = crypto.randomBytes(16).toString("hex");
    const signingString = `${timestamp}.${nonce}.${clientIp}.${rawPayload}`;
    const signature = crypto.createHmac("sha256", sharedSecret).update(signingString).digest("hex");

    let verifyRes: Response;
    try {
      verifyRes = await fetch(authEndpointUrl, {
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
      console.error("[Account Delete Password Verify Network Error]:", netErr instanceof Error ? netErr.message : "unknown");
      return NextResponse.json(
        {
          success: false,
          message: "Unable to verify account credentials right now. Please try again.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (verifyRes.status === 429) {
      return NextResponse.json(
        { success: false, message: "Too many verification attempts. Please try again later." },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    if (verifyRes.status === 404 || verifyRes.status >= 500) {
      return NextResponse.json(
        {
          success: false,
          message: "Account verification service is temporarily unavailable. Please try again.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (!verifyRes.ok) {
      return NextResponse.json(
        { success: false, message: "The current password you entered is incorrect." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const verifyData = await verifyRes.json().catch(() => null);
    if (!verifyData) {
      return NextResponse.json(
        {
          success: false,
          message: "Account verification service returned an invalid response. Please try again.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (verifyData.success !== true || Number(verifyData.customer_id) !== authenticatedCustomerId) {
      return NextResponse.json(
        { success: false, message: "The current password you entered is incorrect." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // 7. Delete WooCommerce Customer Record via WooCommerce REST API (if still present)
    if (wooCustomer) {
      const deletionResult = await deleteWooCustomer(authenticatedCustomerId);
      if (!deletionResult.success) {
        console.error(
          `[Account Delete Error]: Failed to delete WooCommerce customer #${authenticatedCustomerId}:`,
          deletionResult.message
        );
        return NextResponse.json(
          {
            success: false,
            message: "We couldn't complete the account deletion. Please try again.",
          },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }
    }

    // 8. Delete Persistent Customer Cart & Wishlist Documents from Firestore and Revoke Sessions
    await deleteCartFile(`cust_${authenticatedCustomerId}`);
    await deleteWishlistFile(`cust_${authenticatedCustomerId}`);
    await revokeAllCustomerSessions(authenticatedCustomerId);

    // 9. Invalidate Authentication Session Cookies
    const cookieStore = await cookies();
    cookieStore.set(AUTH_COOKIE_NAME, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });

    cookieStore.set(`shopoholics_cart_cust_${authenticatedCustomerId}`, "", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 0,
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        message: "Your account and personal profile data have been permanently deleted.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[Account Delete Exception]:", error instanceof Error ? error.message : "Unexpected error");
    return NextResponse.json(
      { success: false, message: "We couldn't complete the account deletion. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
