import crypto from "crypto";
import net from "net";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  AUTH_COOKIE_NAME,
  encryptSessionPayload,
  getAuthenticatedCustomerSession,
  revokeAllCustomerSessions,
} from "@/lib/auth";
import { updateWooCustomerPassword } from "@/lib/woocommerce";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function getWordPressBaseUrl() {
  const url = process.env.WOOCOMMERCE_URL || process.env.NEXT_PUBLIC_WOOCOMMERCE_STORE_URL || "https://wp.shopoholics.in";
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

/**
 * POST /api/account/password - Change authenticated customer's account password
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Verify Authenticated Customer Session
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId || !session.email) {
      return NextResponse.json(
        { success: false, message: "Authentication required to change password." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json().catch(() => null);
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";
    const confirmPassword = typeof body?.confirmPassword === "string" ? body.confirmPassword : "";

    // 2. Input Validation
    if (!currentPassword) {
      return NextResponse.json(
        { success: false, message: "Current password is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!newPassword || newPassword.length < 6) {
      return NextResponse.json(
        { success: false, message: "New password must be at least 6 characters long." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (newPassword !== confirmPassword) {
      return NextResponse.json(
        { success: false, message: "New password and confirmation password do not match." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const sharedSecret = getWordPressAuthSharedSecret();
    if (!sharedSecret) {
      console.error("[Password Change Config Error]: WP_AUTH_SHARED_SECRET is missing or shorter than 32 characters.");
      return NextResponse.json(
        {
          success: false,
          message: "Unable to verify current password right now. Please try again later.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Re-authenticate Current Password against WordPress Login Endpoint with HMAC signature (fail closed)
    const baseUrl = getWordPressBaseUrl();
    const authEndpointUrl = `${baseUrl}/wp-json/shopoholics/v1/login`;
    const clientIp = getTrustedClientIp(request);
    const rawPayload = JSON.stringify({
      email: session.email.trim().toLowerCase(),
      password: currentPassword,
    });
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
      console.error(
        "[Password Verification Endpoint Network/Timeout Error]:",
        netErr instanceof Error ? netErr.message : "Network error"
      );
      return NextResponse.json(
        {
          success: false,
          message: "Unable to connect to the account verification service. Please try again.",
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
    if (!verifyData || verifyData.success !== true || Number(verifyData.customer_id) !== Number(session.customerId)) {
      if (!verifyData) {
        return NextResponse.json(
          {
            success: false,
            message: "Account verification service returned an invalid response. Please try again.",
          },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { success: false, message: "The current password you entered is incorrect." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    // 4. Update Customer Password in WooCommerce ONLY after verified current password
    const updateResult = await updateWooCustomerPassword(session.customerId, newPassword);

    if (!updateResult.success) {
      return NextResponse.json(
        { success: false, message: updateResult.message || "Failed to update password in WooCommerce." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Revoke all previously issued sessions for this customer and issue a fresh current session
    const revokedBefore = await revokeAllCustomerSessions(session.customerId);
    const freshSessionToken = encryptSessionPayload({
      customerId: session.customerId,
      email: session.email,
      firstName: session.firstName,
      lastName: session.lastName,
      displayName: session.displayName,
      role: session.role,
      createdAt: revokedBefore + 1,
      rememberMe: Boolean(session.rememberMe),
    });

    const maxAge = session.rememberMe ? 30 * 24 * 60 * 60 : 7 * 24 * 60 * 60;
    const cookieStore = await cookies();
    cookieStore.set(AUTH_COOKIE_NAME, freshSessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge,
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        message: "Your account password has been updated successfully!",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[API /api/account/password POST Error]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to update password. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
