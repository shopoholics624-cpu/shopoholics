import { NextRequest, NextResponse } from "next/server";
import { getRazorpayConfig, createRazorpayOrder } from "@/lib/razorpay";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import { parseStrictNumericId } from "@/lib/woocommerce";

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

/**
 * POST /api/payment/razorpay/create - Create a Razorpay Payment Order server-side
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Require authenticated customer session
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to initiate payment." },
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

    const body = await request.json().catch(() => null);
    const safeOrderId = parseStrictNumericId(body?.wooOrderId);
    if (!safeOrderId) {
      return NextResponse.json(
        { success: false, message: "Valid numeric WooCommerce Order ID is required." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const config = getRazorpayConfig();
    if (!config.isConfigured) {
      return NextResponse.json(
        {
          success: false,
          message: "Razorpay payment gateway is not configured on the server.",
        },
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

    // 2. Fetch authoritative WooCommerce order
    const res = await fetch(`${wooCredentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}`, {
      headers: { Authorization: wooCredentials.authHeader },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      return NextResponse.json(
        { success: false, message: "Specified WooCommerce order could not be found." },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const wooOrder = await res.json().catch(() => null);
    if (!wooOrder) {
      return NextResponse.json(
        { success: false, message: "Unable to validate WooCommerce order details." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Enforce strict order ownership
    if (Number(wooOrder.customer_id) !== authenticatedCustomerId) {
      return NextResponse.json(
        { success: false, message: "Forbidden: You are not authorized to pay for this order." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const orderStatus = (wooOrder.status || "pending").toLowerCase();
    if (orderStatus === "processing" || orderStatus === "completed" || Boolean(wooOrder.date_paid)) {
      return NextResponse.json(
        { success: false, message: "This WooCommerce order has already been paid and processed." },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    const orderTotal = parseFloat(wooOrder.total || "0");
    if (!Number.isFinite(orderTotal) || orderTotal <= 0) {
      return NextResponse.json(
        { success: false, message: "Order total is invalid for online payment." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const orderCurrency = (wooOrder.currency || "INR").toUpperCase();

    // 4. Create Razorpay order bound to this WooCommerce order
    let razorpayOrder;
    try {
      razorpayOrder = await createRazorpayOrder({
        amountInRupees: orderTotal,
        currency: orderCurrency,
        receiptId: `rcpt_${safeOrderId}`,
        notes: {
          woo_order_id: safeOrderId,
          customer_id: String(authenticatedCustomerId),
        },
      });
    } catch (rzpErr) {
      console.error(
        `[API /api/payment/razorpay/create] Razorpay gateway failure for order ${safeOrderId}:`,
        rzpErr instanceof Error ? rzpErr.message : "Unexpected gateway error"
      );
      return NextResponse.json(
        { success: false, message: "Unable to initialize Razorpay payment order. Please try again." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Bind the expected Razorpay order ID and amount to the WooCommerce order server-side
    const bindRes = await fetch(`${wooCredentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: wooCredentials.authHeader,
      },
      body: JSON.stringify({
        meta_data: [
          { key: "_expected_razorpay_order_id", value: razorpayOrder.id },
          { key: "_expected_razorpay_amount_paise", value: String(razorpayOrder.amount) },
        ],
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });

    if (!bindRes.ok) {
      console.error(`[API /api/payment/razorpay/create] Failed to bind Razorpay order ${razorpayOrder.id} to Woo order ${safeOrderId}`);
      return NextResponse.json(
        { success: false, message: "Unable to bind payment session to order. Please try again." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        mode: "razorpay",
        razorpayOrderId: razorpayOrder.id,
        amount: razorpayOrder.amount,
        currency: razorpayOrder.currency,
        keyId: config.keyId,
        wooOrderId: safeOrderId,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error(
      "[API /api/payment/razorpay/create POST Error]:",
      error instanceof Error ? error.message : "Unexpected error"
    );
    return NextResponse.json(
      { success: false, message: "Failed to create Razorpay payment order." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
