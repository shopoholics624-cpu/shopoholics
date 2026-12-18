import crypto from "crypto";
import net from "net";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RESET_BY_IP = 10;
const MAX_RESET_BY_EMAIL = 3;

function getWooBaseUrl(): string | null {
  const url = process.env.WOOCOMMERCE_URL || process.env.NEXT_PUBLIC_WOOCOMMERCE_STORE_URL;
  if (!url) return null;
  return url.replace(/\/+$/, "");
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

export async function POST(request: NextRequest) {
  try {
    const clientIp = getTrustedClientIp(request);

    // 1. Persistent IP Rate Limiting (fail closed if store unavailable)
    try {
      const ipCheck = await consumePersistentRateLimit(
        rateLimitDocId("forgot_ip", clientIp),
        MAX_RESET_BY_IP
      );
      if (!ipCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many password reset requests. Please try again later." },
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
      console.error("[Forgot Password IP RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Password reset service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json().catch(() => null);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json(
        { success: false, message: "A valid email address is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Persistent Email-Scoped Rate Limiting to prevent reset-email flooding
    try {
      const emailCheck = await consumePersistentRateLimit(
        rateLimitDocId("forgot_email", email),
        MAX_RESET_BY_EMAIL
      );
      if (!emailCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many password reset requests. Please try again later." },
          {
            status: 429,
            headers: {
              ...NO_STORE_HEADERS,
              "Retry-After": String(emailCheck.retryAfterSeconds),
            },
          }
        );
      }
    } catch (rlErr) {
      console.error("[Forgot Password Email RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Password reset service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const baseUrl = getWooBaseUrl();
    if (baseUrl) {
      // Trigger WordPress native password reset via wp-login.php?action=lostpassword
      const params = new URLSearchParams();
      params.append("user_login", email);
      params.append("wp-submit", "Get New Password");

      await fetch(`${baseUrl}/wp-login.php?action=lostpassword`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      }).catch((err) => {
        console.warn("[Forgot Password WP Trigger Warning]:", err instanceof Error ? err.message : "unknown");
      });
    }

    // Always return clean confirmation to avoid email enumeration security leaks
    return NextResponse.json(
      {
        success: true,
        message: "If an account exists for this email, password reset instructions have been sent.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[Forgot Password API Error]:", error instanceof Error ? error.message : "Unexpected error");
    return NextResponse.json(
      { success: false, message: "An error occurred while processing password reset request." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
