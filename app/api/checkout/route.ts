import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import {
  fetchOfferCouponsAndCategories,
  getWooProductById,
  getWooProductVariations,
  getWooVariationById,
  parseStrictNumericId,
} from "@/lib/woocommerce";
import { readCartFromFile } from "@/lib/cart-store";
import { getFreeGiftBundle, createFreeGiftCartItem } from "@/lib/bundle-utils";
import { getHomepageConfig } from "@/lib/homepage-store";
import { evaluateCartDiscount } from "@/lib/discount-utils";
import { getCustomerOfferUsage, getCustomerTotalOrderCount } from "@/lib/offer-usage-store";
import { normalizeWordPressImageUrl } from "@/lib/utils";
import { CartItem } from "@/types/cart";
import { Product, ProductVariant } from "@/types/product";
import { evaluateWooVariationAvailability, isVariantAvailable } from "@/lib/product-availability";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const MIN_CART_QUANTITY = 1;
const MAX_CART_QUANTITY = 50;
const PROTECTION_PLAN_COST = 990;

const CheckoutShippingSchema = z
  .object({
    firstName: z.string().trim().max(80).optional(),
    lastName: z.string().trim().max(80).optional(),
    fullName: z.string().trim().max(160).optional(),
    company: z.string().trim().max(120).optional(),
    address1: z.string().trim().max(250).optional(),
    addressLine1: z.string().trim().max(250).optional(),
    address2: z.string().trim().max(250).optional(),
    addressLine2: z.string().trim().max(250).optional(),
    city: z.string().trim().max(100).optional(),
    state: z.string().trim().max(100).optional(),
    postcode: z.string().trim().max(20).optional(),
    postalCode: z.string().trim().max(20).optional(),
    country: z.string().trim().max(80).optional(),
    email: z.string().trim().email("A valid shipping email address is required.").max(254),
    phone: z.string().trim().max(30).optional(),
  })
  .refine(
    (s) => Boolean((s.address1 && s.address1.length > 0) || (s.addressLine1 && s.addressLine1.length > 0)),
    { message: "Shipping street address is required.", path: ["address1"] }
  );

const CheckoutGstSchema = z
  .object({
    isGstRequired: z.boolean().optional(),
    gstin: z.string().trim().max(32).optional(),
    businessName: z.string().trim().max(150).optional(),
    businessAddress: z.string().trim().max(300).optional(),
  })
  .optional();

const CheckoutPostBodySchema = z.object({
  shippingAddress: CheckoutShippingSchema,
  gstDetails: CheckoutGstSchema,
});

/**
 * Server-side helper to get WooCommerce Environment Variables safely.
 */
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
 * Revalidates a customer's persisted cart directly server-side against live WooCommerce catalog data,
 * eliminating internal loopback HTTP fetch calls and never trusting client-side prices or IDs.
 */
async function loadAuthoritativeCustomerCart(
  customerId: number,
  customerEmail?: string | null
): Promise<{
  items: CartItem[];
  totals: {
    subtotal: number;
    discountTotal: number;
    shippingTotal: number;
    taxTotal: number;
    total: number;
    totalQuantity: number;
    appliedOffer: any;
  };
}> {
  const storedItems = await readCartFromFile(`cust_${customerId}`);
  const verifiedItems: CartItem[] = [];
  let pendingGift: CartItem | null = null;
  const productCache = new Map<string, Promise<Product | null>>();

  for (const rawItem of storedItems || []) {
    if (!rawItem || rawItem.isFreeGift) continue;

    const safeProductId = parseStrictNumericId(rawItem.productId || rawItem.product?.id);
    if (!safeProductId) {
      throw new Error("INVALID_CART_PRODUCT_ID");
    }

    const qtyNum = Number(rawItem.quantity);
    if (!Number.isInteger(qtyNum) || qtyNum < MIN_CART_QUANTITY || qtyNum > MAX_CART_QUANTITY) {
      throw new Error("INVALID_CART_QUANTITY");
    }

    let wooPromise = productCache.get(safeProductId);
    if (!wooPromise) {
      wooPromise = getWooProductById(safeProductId);
      productCache.set(safeProductId, wooPromise);
    }
    const wooProduct = await wooPromise;
    if (!wooProduct) {
      verifiedItems.push({
        id: rawItem.id || `${safeProductId}-unavailable`,
        productId: safeProductId,
        variationId: null,
        product: rawItem.product,
        selectedVariant: {
          id: `var-${safeProductId}-unavailable`,
          sku: "UNAVAILABLE",
          name: "Unavailable",
          colorName: "Standard",
          colorHex: "#8B0000",
          attributes: {},
          price: 0,
          image: "/images/logo-cropped.png",
          inStock: false,
          stockStatus: "outofstock",
        },
        quantity: qtyNum,
        hasProtectionPlan: Boolean(rawItem.hasProtectionPlan),
        protectionPlanCost: PROTECTION_PLAN_COST,
        selectedAttributes: rawItem.selectedAttributes || {},
        inStock: false,
        unavailable: true,
      });
      continue;
    }

    let livePrice = wooProduct.price;
    let liveImage = wooProduct.featuredImage;
    let liveStockStatus =
      wooProduct.purchasable !== false &&
      wooProduct.inStock !== false &&
      wooProduct.stockStatus !== "outofstock" &&
      !(
        wooProduct.manageStock === true &&
        !wooProduct.backordersAllowed &&
        wooProduct.stockStatus !== "onbackorder" &&
        (typeof wooProduct.stockQuantity !== "number" || wooProduct.stockQuantity < qtyNum)
      );
    let liveSku = wooProduct.sku || `SKU-${wooProduct.id}`;
    let liveVarName = "Standard Edition";
    let verifiedVarId: number | null = null;
    let liveManageStock = Boolean(wooProduct.manageStock);
    let liveStockQuantity: number | null = wooProduct.stockQuantity ?? null;
    let liveBackordersAllowed = Boolean(wooProduct.backordersAllowed);
    let liveOnSale = Boolean(wooProduct.onSale);

    const isVariableItem = wooProduct.type === "variable" || wooProduct.hasVariations;
    const rawVarInput = rawItem.variationId || rawItem.selectedVariant?.wooVariationId || null;
    const safeVarId =
      isVariableItem && rawVarInput !== null && rawVarInput !== undefined
        ? parseStrictNumericId(String(rawVarInput).replace(/^var-/, ""))
        : null;

    if (isVariableItem) {
      if (!safeVarId) {
        liveStockStatus = false;
      } else {
        const cachedVar = (wooProduct.variants || []).find(
          (v) =>
            String(v.wooVariationId) === safeVarId ||
            String(v.id) === `var-${safeVarId}`
        );
        if (cachedVar) {
          livePrice = cachedVar.price;
          liveImage = cachedVar.image || liveImage;
          liveStockStatus = isVariantAvailable(cachedVar, qtyNum);
          liveSku = cachedVar.sku || liveSku;
          liveVarName = cachedVar.name || liveVarName;
          liveManageStock = Boolean(cachedVar.manageStock);
          liveStockQuantity = cachedVar.stockQuantity ?? null;
          liveBackordersAllowed = Boolean(cachedVar.backordersAllowed);
          liveOnSale = typeof cachedVar.onSale === "boolean" ? cachedVar.onSale : liveOnSale;
          verifiedVarId = Number(safeVarId);
        } else {
          let matchingVar: any = null;
          try {
            matchingVar = await getWooVariationById(safeProductId, safeVarId);
          } catch {
            const allVars = await getWooProductVariations(safeProductId).catch(() => []);
            matchingVar = allVars.find((v) => String(v.id) === safeVarId) || null;
          }
          if (matchingVar) {
            const avail = evaluateWooVariationAvailability(matchingVar, undefined, qtyNum);
            livePrice = parseFloat(matchingVar.price || matchingVar.regular_price || String(wooProduct.price));
            liveImage = normalizeWordPressImageUrl(matchingVar.image?.src) || liveImage;
            liveStockStatus = avail.available;
            liveSku = matchingVar.sku || liveSku;
            liveManageStock = avail.manageStock;
            liveStockQuantity = avail.stockQuantity;
            liveBackordersAllowed = avail.backordersAllowed;
            liveOnSale = Boolean(matchingVar.on_sale);
            verifiedVarId = Number(matchingVar.id);
          } else {
            liveStockStatus = false;
          }
        }
      }
    }

    const selectedVariant: ProductVariant = {
      id: verifiedVarId ? `var-${verifiedVarId}` : `var-${safeProductId}-default`,
      wooVariationId: verifiedVarId ?? undefined,
      sku: liveSku,
      name: liveVarName,
      colorName: rawItem.selectedVariant?.colorName || "Standard",
      colorHex: rawItem.selectedVariant?.colorHex || "#8B0000",
      storage: rawItem.selectedVariant?.storage || undefined,
      attributes: rawItem.selectedAttributes || rawItem.selectedVariant?.attributes || {},
      price: livePrice,
      image: liveImage,
      inStock: liveStockStatus,
      stockStatus: liveStockStatus ? "instock" : "outofstock",
      onSale: liveOnSale,
      manageStock: liveManageStock,
      stockQuantity: liveStockQuantity,
      backordersAllowed: liveBackordersAllowed,
    };

    const updatedProduct: Product = {
      ...wooProduct,
      price: livePrice,
      featuredImage: liveImage,
      inStock: liveStockStatus,
      stockStatus: liveStockStatus ? "instock" : "outofstock",
    };

    verifiedItems.push({
      id: rawItem.id || `${wooProduct.id}-${selectedVariant.id}`,
      productId: String(wooProduct.id),
      variationId: verifiedVarId,
      product: updatedProduct,
      selectedVariant,
      quantity: qtyNum,
      hasProtectionPlan: Boolean(rawItem.hasProtectionPlan),
      protectionPlanCost: PROTECTION_PLAN_COST,
      selectedAttributes: selectedVariant.attributes,
      inStock: liveStockStatus,
      unavailable: !liveStockStatus,
    });

    const freeGiftBundle = getFreeGiftBundle(wooProduct);
    if (freeGiftBundle) {
      pendingGift = createFreeGiftCartItem(wooProduct, selectedVariant, freeGiftBundle, qtyNum);
    }
  }

  if (pendingGift) {
    verifiedItems.push(pendingGift);
  }

  const subtotalCents = verifiedItems.reduce((sum, item) => {
    if (!item || item.isFreeGift || item.unavailable) return sum;
    const price = item.selectedVariant?.price ?? item.product?.price ?? 0;
    return sum + Math.round(price * 100) * item.quantity;
  }, 0);
  const subtotal = Math.round(subtotalCents) / 100;

  const totalQuantity = verifiedItems.reduce(
    (sum, item) => (item && !item.isFreeGift && !item.unavailable ? sum + item.quantity : sum),
    0
  );

  let discountTotal = 0;
  let appliedOffer: any = null;

  const config = await getHomepageConfig();
  const activeOffers = config.offers || [];
  const [{ couponsByCode, couponErrorsByCode, categories }, usage, orderCount] = await Promise.all([
    fetchOfferCouponsAndCategories(activeOffers, true),
    getCustomerOfferUsage(customerId),
    getCustomerTotalOrderCount(customerId),
  ]);

  const evaluation = evaluateCartDiscount(
    verifiedItems,
    activeOffers,
    {
      customerId,
      email: customerEmail || null,
      totalOrderCount: orderCount,
      usedOffers: usage,
    },
    undefined,
    {
      couponsByCode,
      couponErrorsByCode,
      categories,
    }
  );

  if (evaluation.couponVerificationError) {
    throw new Error("COUPON_VERIFICATION_UNAVAILABLE");
  }

  discountTotal = evaluation.discountTotal;
  appliedOffer = evaluation.appliedOffer;

  const totalCents = Math.max(0, subtotalCents - Math.round(discountTotal * 100));
  const total = Math.round(totalCents) / 100;

  return {
    items: verifiedItems,
    totals: {
      subtotal,
      discountTotal,
      shippingTotal: 0,
      taxTotal: 0,
      total,
      totalQuantity,
      appliedOffer,
    },
  };
}

/**
 * POST /api/checkout - Create a WooCommerce Order server-side
 */
export async function POST(request: NextRequest) {
  try {
    // 1. Require authenticated customer session so every order has an authoritative owner
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to place an order." },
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

    const credentials = getWooCommerceCredentials();
    if (!credentials) {
      return NextResponse.json(
        { success: false, message: "Order service is currently unavailable. Please try again later." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const rawBody = await request.json().catch(() => null);
    const parsedBody = CheckoutPostBodySchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          success: false,
          message: parsedBody.error.issues[0]?.message || "Valid shipping details are required to place an order.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { shippingAddress, gstDetails } = parsedBody.data;

    // 2. Load & verify cart directly via server-side WooCommerce helper (no internal loopback HTTP fetch)
    let cartData;
    try {
      cartData = await loadAuthoritativeCustomerCart(
        authenticatedCustomerId,
        shippingAddress.email || session.email
      );
    } catch (cartErr: any) {
      if (cartErr?.message === "INVALID_CART_PRODUCT_ID" || cartErr?.message === "INVALID_CART_QUANTITY") {
        return NextResponse.json(
          { success: false, message: "Invalid item reference or quantity in your shopping bag." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      if (cartErr?.message === "COUPON_VERIFICATION_UNAVAILABLE") {
        return NextResponse.json(
          {
            success: false,
            message: "Unable to verify promotional coupon eligibility right now. Please try again.",
          },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      console.error("[Checkout API] Failed to load server-side cart:", cartErr);
      return NextResponse.json(
        { success: false, message: "Unable to validate your shopping bag. Please try again." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const cartItems = cartData.items || [];
    if (cartItems.length === 0) {
      return NextResponse.json(
        { success: false, message: "Your shopping bag is empty. Please add items before checking out." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Server-side stock validation before order creation
    const outOfStockItems = cartItems.filter(
      (item: any) =>
        item.unavailable === true ||
        item.selectedVariant?.inStock === false ||
        item.selectedVariant?.stockStatus === "outofstock"
    );

    if (outOfStockItems.length > 0) {
      return NextResponse.json(
        {
          success: false,
          message: "This product is currently out of stock.",
          outOfStockItems: outOfStockItems.map((i: any) => i.product?.title || i.id),
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    // 4. Format Line Items strictly (never fall back to a hardcoded product ID)
    const lineItems: any[] = [];
    for (const item of cartItems) {
      if (item.isFreeGift) {
        const giftId = parseStrictNumericId(item.productId || item.product?.id);
        if (!giftId) {
          return NextResponse.json(
            { success: false, message: "Invalid complimentary gift product reference." },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        lineItems.push({
          product_id: Number(giftId),
          quantity: item.quantity,
        });
        continue;
      }

      const safeParentId = parseStrictNumericId(item.productId || item.product?.id);
      if (!safeParentId) {
        return NextResponse.json(
          { success: false, message: "Invalid product reference in cart." },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }

      const safeVarId = item.variationId
        ? parseStrictNumericId(String(item.variationId).replace(/^var-/, ""))
        : null;

      const metaData: Array<{ key: string; value: string }> = [];
      if (item.selectedAttributes) {
        Object.entries(item.selectedAttributes).forEach(([key, val]) => {
          if (typeof val === "string" && val.trim()) {
            metaData.push({ key, value: val.trim() });
          }
        });
      }

      lineItems.push({
        product_id: Number(safeParentId),
        ...(safeVarId ? { variation_id: Number(safeVarId) } : {}),
        quantity: item.quantity,
        ...(metaData.length > 0 ? { meta_data: metaData } : {}),
      });
    }

    if (lineItems.length === 0) {
      return NextResponse.json(
        { success: false, message: "No purchasable items found in your shopping bag." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const billingAddress = {
      first_name: shippingAddress.firstName || shippingAddress.fullName?.split(" ")[0] || "Customer",
      last_name: shippingAddress.lastName || shippingAddress.fullName?.split(" ").slice(1).join(" ") || "Valued",
      company: shippingAddress.company || "",
      address_1: shippingAddress.address1 || shippingAddress.addressLine1 || "",
      address_2: shippingAddress.address2 || shippingAddress.addressLine2 || "",
      city: shippingAddress.city || "",
      state: shippingAddress.state || "",
      postcode: shippingAddress.postcode || shippingAddress.postalCode || "",
      country: shippingAddress.country === "India" ? "IN" : shippingAddress.country || "IN",
      email: shippingAddress.email,
      phone: shippingAddress.phone || "",
    };

    const shippingAddressObj = { ...billingAddress };

    const couponLines: any[] = [];

    // Only apply coupon_lines when the authoritative WooCommerce-validated offer/coupon passed all restrictions
    if (cartData.totals?.appliedOffer?.code && cartData.totals.discountTotal > 0) {
      couponLines.push({ code: cartData.totals.appliedOffer.code });
    }

    const metaData: Array<{ key: string; value: string }> = [
      { key: "_shopoholics_customer_id", value: String(authenticatedCustomerId) },
    ];
    if (cartData.totals?.appliedOffer?.id && cartData.totals.discountTotal > 0) {
      metaData.push({ key: "_applied_offer_id", value: String(cartData.totals.appliedOffer.id) });
    }

    const orderPayload: any = {
      customer_id: authenticatedCustomerId,
      payment_method: "razorpay",
      payment_method_title: "Razorpay Secure Gateway",
      set_paid: false,
      status: "pending",
      billing: billingAddress,
      shipping: shippingAddressObj,
      line_items: lineItems,
      meta_data: metaData,
      ...(couponLines.length > 0 ? { coupon_lines: couponLines } : {}),
    };

    // 5. Create authoritative WooCommerce order — fail securely if creation fails
    let wooRes: Response;
    try {
      wooRes = await fetch(`${credentials.baseUrl}/wp-json/wc/v3/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: credentials.authHeader,
        },
        body: JSON.stringify(orderPayload),
        cache: "no-store",
      });
    } catch (netErr) {
      console.error("[Checkout API] WooCommerce order creation network error:", netErr);
      return NextResponse.json(
        { success: false, message: "Unable to connect to store order service. Please try again." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    if (!wooRes.ok) {
      const errBody = await wooRes.text().catch(() => "");
      console.error(`[Checkout API] WooCommerce order creation failed (${wooRes.status}):`, errBody);
      let parsedErr: any = null;
      try {
        parsedErr = JSON.parse(errBody);
      } catch {
        parsedErr = null;
      }
      if (parsedErr?.code === "woocommerce_rest_invalid_coupon") {
        return NextResponse.json(
          {
            success: false,
            code: "COUPON_INVALID",
            message:
              "The promotional coupon is not eligible for one or more items or conditions in your bag. Please refresh your cart and try again.",
          },
          { status: 409, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { success: false, message: "Unable to create order with store backend. Please try again." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const wooOrderResponse = await wooRes.json().catch(() => null);
    const safeOrderId = parseStrictNumericId(wooOrderResponse?.id);
    if (!safeOrderId) {
      console.error("[Checkout API] WooCommerce returned an order without a valid numeric ID.");
      return NextResponse.json(
        { success: false, message: "Order backend returned an invalid order reference." },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const orderNumber = String(wooOrderResponse.number || safeOrderId);
    const wooOrderTotal = parseFloat(wooOrderResponse.total || "0");
    const wooDiscountTotal = parseFloat(wooOrderResponse.discount_total || "0");
    const expectedTotal = Math.round(cartData.totals.total * 100) / 100;
    const expectedDiscount = Math.round(cartData.totals.discountTotal * 100) / 100;

    // 6. Strict Pricing Reconciliation: Never allow an order with mismatched totals to proceed to payment
    const totalMismatch =
      !Number.isFinite(wooOrderTotal) ||
      wooOrderTotal <= 0 ||
      Math.abs(wooOrderTotal - expectedTotal) > 0.05;
    const discountMismatch =
      !Number.isFinite(wooDiscountTotal) ||
      Math.abs(wooDiscountTotal - expectedDiscount) > 0.05;

    if (totalMismatch || discountMismatch) {
      console.error("[Checkout API] Authoritative WooCommerce total mismatch; cancelling order:", {
        orderId: safeOrderId,
        expectedTotal,
        wooOrderTotal,
        expectedDiscount,
        wooDiscountTotal,
      });

      // Void mismatched pending order so no inconsistent order remains
      try {
        await fetch(`${credentials.baseUrl}/wp-json/wc/v3/orders/${safeOrderId}?force=true`, {
          method: "DELETE",
          headers: { Authorization: credentials.authHeader },
          cache: "no-store",
        });
      } catch (cancelErr) {
        console.error(`[Checkout API] Failed to cleanup mismatched order ${safeOrderId}:`, cancelErr);
      }

      return NextResponse.json(
        {
          success: false,
          code: "ORDER_TOTAL_MISMATCH",
          message: "Unable to reconcile order total with store backend. Please refresh your cart and try again.",
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    const orderTotal = Math.round(wooOrderTotal * 100) / 100;
    const orderStatus = wooOrderResponse.status || "pending";

    return NextResponse.json(
      {
        success: true,
        order: {
          id: safeOrderId,
          orderNumber: `#CL-${orderNumber}`,
          total: orderTotal,
          subtotal: cartData.totals.subtotal,
          discountTotal: cartData.totals.discountTotal,
          appliedOffer: cartData.totals.appliedOffer || null,
          status: orderStatus,
          date: new Date().toISOString(),
          items: cartItems,
          shippingAddress,
          gstDetails,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[API /api/checkout POST Error]:", error);
    return NextResponse.json(
      { success: false, message: "An unexpected error occurred while placing your order. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
