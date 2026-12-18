import { NextRequest, NextResponse } from "next/server";
import { getRazorpayConfig, verifyRazorpaySignature } from "@/lib/razorpay";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import { recordCustomerOfferUsage } from "@/lib/offer-usage-store";
import { parseStrictNumericId } from "@/lib/woocommerce";
import { writeCartToFile } from "@/lib/cart-store";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function getWooCommerceCredentials() {
  const url = process.env.WOOCOMMERCE_URL;
  const key = process.env.WOOCOMMERCE_CONSUMER_KEY;
  const secret = process.env.WOOCOMMERCE_CONSUMER_SECRET;

  if (
    !url ||
    !key ||
    !secret ||
    url === "https://example.com" ||
    key.includes("dummy") ||
    secret.includes("dummy")
  ) {
    return null;
  }

  return {
    baseUrl: url.replace(/\/+$/, ""),
    authHeader: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
  };
}

function getRazorpayApiBaseUrl(): string {
  if (process.env.NODE_ENV !== "production" && process.env.RAZORPAY_API_BASE_URL) {
    return process.env.RAZORPAY_API_BASE_URL.replace(/\/+$/, "");
  }
  return "https://api.razorpay.com";
}

function getOrderMetaValue(metaData: any, key: string): string | null {
  if (!Array.isArray(metaData)) return null;
  const found = metaData.find((m: any) => m && m.key === key);
  if (!found || found.value === undefined || found.value === null) return null;
  return String(found.value).trim();
}

/**
 * Atomically claims a Razorpay payment ID in Firestore to prevent replay / cross-order reuse.
 * Returns { ok: true } if claimed (or Firebase unconfigured), { ok: false, duplicate: true } if already used.
 */
async function claimVerifiedPaymentId(record: {
  razorpayPaymentId: string;
  razorpayOrderId: string;
  wooOrderId: string;
  customerId: number;
  amountPaise: number;
}): Promise<{ ok: boolean; duplicate?: boolean }> {
  if (!process.env.FIREBASE_PROJECT_ID || !process.env.FIREBASE_CLIENT_EMAIL || !process.env.FIREBASE_PRIVATE_KEY) {
    return { ok: true };
  }

  try {
    const db = getDb();
    const docRef = db.collection("verified_razorpay_payments").doc(record.razorpayPaymentId);
    await docRef.create({
      ...record,
      verifiedAt: Date.now(),
    });
    return { ok: true };
  } catch (err: any) {
    const msg = String(err?.message || "");
    if (err?.code === 6 || msg.includes("ALREADY_EXISTS")) {
      return { ok: false, duplicate: true };
    }
    throw err;
  }
}

/**
 * POST /api/payment/razorpay/verify - Verify Razorpay payment signature & server-side payment status
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Require authenticated customer session
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to verify payment." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const authenticatedCustomerId = Number(session.customerId);
    if (!Number.isInteger(authenticatedCustomerId) || authenticatedCustomerId <= 0) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Invalid authenticated session." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const body = await request.json();
    const safeOrderId = parseStrictNumericId(body?.wooOrderId);
    const razorpayOrderId = typeof body?.razorpayOrderId === "string" ? body.razorpayOrderId.trim() : "";
    const razorpayPaymentId = typeof body?.razorpayPaymentId === "string" ? body.razorpayPaymentId.trim() : "";
    const razorpaySignature = typeof body?.razorpaySignature === "string" ? body.razorpaySignature.trim() : "";

    if (
      !safeOrderId ||
      !/^[A-Za-z0-9_]+$/.test(razorpayOrderId) ||
      !/^[A-Za-z0-9_]+$/.test(razorpayPaymentId) ||
      !/^[a-fA-F0-9]{64}$/.test(razorpaySignature)
    ) {
      return NextResponse.json(
        { success: false, message: "Invalid or missing Razorpay verification parameters." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const rzpConfig = getRazorpayConfig();
    if (!rzpConfig.isConfigured) {
      return NextResponse.json(
        { success: false, message: "Razorpay gateway is not configured on the server." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const wooCredentials = getWooCommerceCredentials();
    if (!wooCredentials) {
      return NextResponse.json(
        { success: false, message: "Store order service is not configured." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Cryptographic HMAC SHA256 Signature Verification
    const isSignatureValid = verifyRazorpaySignature({
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
    });

    if (!isSignatureValid) {
      return NextResponse.json(
        {
          success: false,
          message: "Security Alert: Razorpay payment signature verification failed. The order has not been confirmed.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Fetch authoritative WooCommerce order & enforce ownership + binding + replay checks
    const getRes = await fetch(`${wooCredentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}`, {
      headers: { Authorization: wooCredentials.authHeader },
      cache: "no-store",
    });

    if (!getRes.ok) {
      return NextResponse.json(
        { success: false, message: "Specified WooCommerce order could not be found." },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const wooOrder = await getRes.json();

    if (Number(wooOrder.customer_id) !== authenticatedCustomerId) {
      return NextResponse.json(
        { success: false, message: "Forbidden: You are not authorized to verify payment for this order." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const currentStatus = (wooOrder.status || "").toLowerCase();
    const existingVerifiedPaymentId = getOrderMetaValue(wooOrder.meta_data, "_verified_razorpay_payment_id");
    if (
      currentStatus === "processing" ||
      currentStatus === "completed" ||
      Boolean(wooOrder.date_paid) ||
      Boolean(existingVerifiedPaymentId)
    ) {
      return NextResponse.json(
        {
          success: false,
          message: "Order has already been paid. Duplicate payment verification rejected.",
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    // Verify server-bound Razorpay order ID
    const expectedRazorpayOrderId = getOrderMetaValue(wooOrder.meta_data, "_expected_razorpay_order_id");
    if (!expectedRazorpayOrderId || expectedRazorpayOrderId !== razorpayOrderId) {
      return NextResponse.json(
        {
          success: false,
          message: "Razorpay order ID mismatch: payment does not belong to this order.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const wooOrderTotal = parseFloat(wooOrder.total || "0");
    const expectedAmountPaise = Math.round(wooOrderTotal * 100);
    if (!Number.isFinite(wooOrderTotal) || expectedAmountPaise <= 0) {
      return NextResponse.json(
        { success: false, message: "Invalid WooCommerce order total." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const expectedMetaAmountPaise = getOrderMetaValue(wooOrder.meta_data, "_expected_razorpay_amount_paise");
    if (expectedMetaAmountPaise && Number(expectedMetaAmountPaise) !== expectedAmountPaise) {
      return NextResponse.json(
        { success: false, message: "Order amount mismatch detected." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const expectedCurrency = (wooOrder.currency || "INR").toUpperCase();

    // 4. Confirm payment & order details directly with Razorpay server-side API
    const rzpBase = getRazorpayApiBaseUrl();
    const rzpAuth = `Basic ${Buffer.from(`${rzpConfig.keyId}:${rzpConfig.keySecret}`).toString("base64")}`;

    const [rzpPayRes, rzpOrderRes] = await Promise.all([
      fetch(`${rzpBase}/v1/payments/${encodeURIComponent(razorpayPaymentId)}`, {
        headers: { Authorization: rzpAuth },
        cache: "no-store",
      }),
      fetch(`${rzpBase}/v1/orders/${encodeURIComponent(razorpayOrderId)}`, {
        headers: { Authorization: rzpAuth },
        cache: "no-store",
      }),
    ]);

    if (!rzpPayRes.ok || !rzpOrderRes.ok) {
      return NextResponse.json(
        { success: false, message: "Unable to confirm payment status with Razorpay." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const rzpPayment = await rzpPayRes.json();
    const rzpOrder = await rzpOrderRes.json();

    if (
      rzpPayment?.id !== razorpayPaymentId ||
      rzpPayment?.order_id !== razorpayOrderId ||
      rzpOrder?.id !== razorpayOrderId
    ) {
      return NextResponse.json(
        { success: false, message: "Razorpay payment/order cross-reference mismatch." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (rzpOrder?.notes?.woo_order_id && String(rzpOrder.notes.woo_order_id) !== safeOrderId) {
      return NextResponse.json(
        { success: false, message: "Razorpay order is bound to a different store order." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (String(rzpPayment?.status || "").toLowerCase() !== "captured") {
      return NextResponse.json(
        {
          success: false,
          message: `Payment is not captured (status: ${rzpPayment?.status || "unknown"}).`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (
      Number(rzpPayment.amount) !== expectedAmountPaise ||
      Number(rzpOrder.amount) !== expectedAmountPaise ||
      String(rzpPayment.currency || "").toUpperCase() !== expectedCurrency
    ) {
      return NextResponse.json(
        {
          success: false,
          message: "Captured payment amount or currency does not match the order total.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Claim payment ID atomically to block replay / cross-order reuse
    const claimResult = await claimVerifiedPaymentId({
      razorpayPaymentId,
      razorpayOrderId,
      wooOrderId: safeOrderId,
      customerId: authenticatedCustomerId,
      amountPaise: expectedAmountPaise,
    });

    if (!claimResult.ok && claimResult.duplicate) {
      return NextResponse.json(
        {
          success: false,
          message: "Payment replay rejected: this Razorpay payment has already been applied.",
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    // 6. Retrieve applied offer ID strictly from trusted server-side WooCommerce order metadata
    const activeOfferId = getOrderMetaValue(wooOrder.meta_data, "_applied_offer_id");

    // 7. Update WooCommerce Order Status to Processing & Set Paid
    const updateRes = await fetch(`${wooCredentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: wooCredentials.authHeader,
      },
      body: JSON.stringify({
        status: "processing",
        set_paid: true,
        transaction_id: razorpayPaymentId,
        payment_method: "razorpay",
        payment_method_title: "Razorpay Secure Gateway",
        meta_data: [
          { key: "_razorpay_order_id", value: razorpayOrderId },
          { key: "_razorpay_payment_id", value: razorpayPaymentId },
          { key: "_verified_razorpay_payment_id", value: razorpayPaymentId },
          { key: "_verified_razorpay_amount_paise", value: String(expectedAmountPaise) },
        ],
      }),
      cache: "no-store",
    });

    if (!updateRes.ok) {
      return NextResponse.json(
        { success: false, message: "Payment verified, but failed to update order status in store." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const updatedOrder = await updateRes.json();
    const updatedWooStatus = updatedOrder.status || "processing";

    // 8. Append Order Note in WooCommerce
    await fetch(`${wooCredentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: wooCredentials.authHeader,
      },
      body: JSON.stringify({
        note: `Razorpay Payment Verified: Payment ID: ${razorpayPaymentId}, Razorpay Order ID: ${razorpayOrderId}, Amount: ${expectedAmountPaise} paise`,
        customer_note: false,
      }),
      cache: "no-store",
    });

    // 9. Record Customer Offer Usage in Firestore using trusted order metadata
    if (activeOfferId) {
      try {
        await recordCustomerOfferUsage(authenticatedCustomerId, activeOfferId, safeOrderId);
      } catch (usageErr) {
        console.warn("[Razorpay Verify API] Error recording offer usage:", usageErr);
      }
    }

    // 10. Clear server-side customer cart directly
    try {
      await writeCartToFile(`cust_${authenticatedCustomerId}`, []);
    } catch (err) {
      console.warn("[Razorpay Verify API] Non-blocking cart clear warning:", err);
    }

    return NextResponse.json(
      {
        success: true,
        wooOrderId: safeOrderId,
        razorpayPaymentId,
        status: updatedWooStatus,
        message: "Razorpay payment verified and WooCommerce order updated to processing.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error: any) {
    console.error("[API /api/payment/razorpay/verify POST Error]:", error);
    return NextResponse.json(
      { success: false, message: "An unexpected error occurred during Razorpay signature verification." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
