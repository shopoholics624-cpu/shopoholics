import crypto from "crypto";
import net from "net";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { AUTH_COOKIE_NAME, encryptSessionPayload } from "@/lib/auth";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_REGISTER_BY_IP = 5;
const MAX_REGISTER_BY_EMAIL = 5;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;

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

    // 1. Persistent IP Rate Limiting before heavy processing
    try {
      const ipCheck = await consumePersistentRateLimit(
        rateLimitDocId("register_ip", clientIp),
        MAX_REGISTER_BY_IP
      );
      if (!ipCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many registration attempts. Please try again later." },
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
      console.error("[Register RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Registration service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json().catch(() => null);
    const firstName = typeof body?.firstName === "string" ? body.firstName.trim() : "";
    const lastName = typeof body?.lastName === "string" ? body.lastName.trim() : "";
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : "";
    const phone = typeof body?.phone === "string" ? body.phone.trim() : "";

    // 2. Input Validation
    if (!firstName || !lastName || !email || !password) {
      return NextResponse.json(
        { success: false, message: "First Name, Last Name, Email, and Password are required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json(
        { success: false, message: "Please provide a valid email address." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (password !== confirmPassword) {
      return NextResponse.json(
        { success: false, message: "Password and Confirm Password do not match." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return NextResponse.json(
        { success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.` },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
      return NextResponse.json(
        { success: false, message: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.` },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Persistent Email-Scoped Rate Limiting
    try {
      const emailCheck = await consumePersistentRateLimit(
        rateLimitDocId("register_email", email),
        MAX_REGISTER_BY_EMAIL
      );
      if (!emailCheck.allowed) {
        return NextResponse.json(
          { success: false, message: "Too many registration attempts. Please try again later." },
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
      console.error("[Register Email RateLimit Unavailable]:", rlErr instanceof Error ? rlErr.message : "unknown");
      return NextResponse.json(
        { success: false, message: "Registration service is temporarily unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const credentials = getWooCredentials();
    if (!credentials) {
      return NextResponse.json(
        { success: false, message: "Registration service is temporarily unavailable." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 4. Create Customer in WooCommerce REST API without revealing existing-email status
    const checkRes = await fetch(
      `${credentials.baseUrl}/wp-json/wc/v3/customers?email=${encodeURIComponent(email)}`,
      {
        headers: { Authorization: credentials.authHeader },
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      }
    );

    if (checkRes.ok) {
      const existing = await checkRes.json().catch(() => null);
      if (Array.isArray(existing) && existing.length > 0) {
        return NextResponse.json(
          {
            success: false,
            message: "Unable to complete registration. Please verify your details or sign in.",
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
    }

    const customerPayload = {
      email,
      first_name: firstName,
      last_name: lastName,
      username: email,
      password,
      billing: {
        first_name: firstName,
        last_name: lastName,
        email,
        phone,
      },
      shipping: {
        first_name: firstName,
        last_name: lastName,
      },
    };

    const createRes = await fetch(`${credentials.baseUrl}/wp-json/wc/v3/customers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: credentials.authHeader,
      },
      body: JSON.stringify(customerPayload),
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });

    const wooCustomer = await createRes.json().catch(() => null);

    if (!createRes.ok || !wooCustomer?.id) {
      if (createRes.status >= 500) {
        return NextResponse.json(
          { success: false, message: "Registration service is temporarily unavailable. Please try again." },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      // Generic error avoids exposing whether an email or username is already registered
      return NextResponse.json(
        {
          success: false,
          message: "Unable to complete registration. Please verify your details or sign in.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Create HTTP-Only Cookie Session
    const sessionToken = encryptSessionPayload({
      customerId: wooCustomer.id,
      email: wooCustomer.email,
      firstName: wooCustomer.first_name || firstName,
      lastName: wooCustomer.last_name || lastName,
      createdAt: Date.now(),
      rememberMe: true,
    });

    const cookieStore = await cookies();
    cookieStore.set(AUTH_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 30 * 24 * 60 * 60, // 30 days
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        message: "Customer account registered successfully.",
        customer: {
          id: wooCustomer.id,
          email: wooCustomer.email,
          firstName: wooCustomer.first_name,
          lastName: wooCustomer.last_name,
        },
      },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[Register API Error]:", error instanceof Error ? error.message : "Unexpected error");
    return NextResponse.json(
      { success: false, message: "An unexpected error occurred during customer registration." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
