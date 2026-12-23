import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "crypto";
import { z } from "zod";
import {
  fetchOfferCouponsAndCategories,
  getWooProductById,
  getWooProductVariations,
  getWooVariationById,
  parseStrictNumericId,
} from "@/lib/woocommerce";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import { readCartFromFile, writeCartToFile } from "@/lib/cart-store";
import { CartItem } from "@/types/cart";
import { Product, ProductVariant } from "@/types/product";
import { getFreeGiftBundle, createFreeGiftCartItem } from "@/lib/bundle-utils";
import { getHomepageConfig } from "@/lib/homepage-store";
import { evaluateCartDiscount } from "@/lib/discount-utils";
import { getCustomerOfferUsage, getCustomerTotalOrderCount } from "@/lib/offer-usage-store";
import { normalizeWordPressImageUrl } from "@/lib/utils";
import { isColourAttribute } from "@/lib/attribute-utils";
import {
  doesVariantMatchAttributes,
  evaluateWooVariationAvailability,
  hasRealVariationsLoaded,
  isVariantAvailable,
} from "@/lib/product-availability";

async function getCachedWooProductById(
  productId: string,
  cache?: Map<string, Promise<Product | null>>
): Promise<Product | null> {
  if (!cache) return getWooProductById(productId);
  let promise = cache.get(productId);
  if (!promise) {
    promise = getWooProductById(productId);
    cache.set(productId, promise);
  }
  return promise;
}

const MIN_CART_QUANTITY = 1;
const MAX_CART_QUANTITY = 50;
const PROTECTION_PLAN_COST = 990;

const strictNumericIdSchema = z.union([
  z.string().trim().regex(/^[1-9]\d*$/, "Product/variation ID must be a positive integer"),
  z.number().int().positive("Product/variation ID must be a positive integer"),
]);

const CartPostBodySchema = z
  .object({
    productId: strictNumericIdSchema.optional(),
    variationId: strictNumericIdSchema.nullable().optional(),
    product: z.object({ id: strictNumericIdSchema.optional() }).optional(),
    selectedVariant: z
      .object({
        wooVariationId: strictNumericIdSchema.nullable().optional(),
      })
      .optional(),
    quantity: z
      .number()
      .int("Quantity must be a whole number.")
      .min(MIN_CART_QUANTITY, `Quantity must be at least ${MIN_CART_QUANTITY}.`)
      .max(MAX_CART_QUANTITY, `Quantity must not exceed ${MAX_CART_QUANTITY}.`)
      .optional()
      .default(1),
    selectedAttributes: z.record(z.string().max(64), z.string().max(120)).optional(),
    isCardAdd: z.boolean().optional(),
  })
  .refine(
    (data) =>
      parseStrictNumericId(data.productId ?? data.product?.id) !== null,
    { message: "A valid positive numeric product ID is required.", path: ["productId"] }
  );

const CartPutBodySchema = z
  .object({
    itemId: z.string().trim().min(1, "Missing item ID").max(120),
    quantity: z
      .number()
      .int("Quantity must be a whole number.")
      .min(MIN_CART_QUANTITY, `Quantity must be at least ${MIN_CART_QUANTITY}.`)
      .max(MAX_CART_QUANTITY, `Quantity must not exceed ${MAX_CART_QUANTITY}.`)
      .optional(),
    hasProtectionPlan: z.boolean().optional(),
  })
  .refine((data) => data.quantity !== undefined || data.hasProtectionPlan !== undefined, {
    message: "Either quantity or hasProtectionPlan must be provided.",
  });

const GUEST_SESSION_COOKIE_NAME = "shopoholics_cart_session";
const GUEST_CART_SESSION_REGEX =
  /^cart_sess_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{10,16}_[a-z0-9]{1,12})$/i;

function isValidGuestCartSessionId(value: string): boolean {
  return typeof value === "string" && value.length <= 80 && GUEST_CART_SESSION_REGEX.test(value);
}

function buildInvalidGuestCartResponse() {
  const response = NextResponse.json(
    {
      success: false,
      message: "Invalid guest session cookie.",
      items: [],
      totals: { subtotal: 0, discountTotal: 0, shippingTotal: 0, taxTotal: 0, total: 0, totalQuantity: 0 },
    },
    { status: 400 }
  );
  response.cookies.set(GUEST_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}

interface ResolvedCartContext {
  cartKey: string;
  customerId: number | null;
  customerEmail: string | null;
  guestSessionId: string;
  isNewGuestSession: boolean;
  invalidGuestCookie: boolean;
}

/**
 * Resolves the authenticated customer cart key or guest session cart key.
 */
async function resolveCartContext(): Promise<ResolvedCartContext> {
  const cookieStore = await cookies();
  const customerSession = await getAuthenticatedCustomerSession();

  if (customerSession && customerSession.customerId) {
    const custId = customerSession.customerId;
    return {
      cartKey: `cust_${custId}`,
      customerId: custId,
      customerEmail: customerSession.email || null,
      guestSessionId: "",
      isNewGuestSession: false,
      invalidGuestCookie: false,
    };
  }

  // Guest Cart Session
  const existingGuestSession = cookieStore.get(GUEST_SESSION_COOKIE_NAME)?.value;
  if (existingGuestSession !== undefined && existingGuestSession !== "") {
    if (!isValidGuestCartSessionId(existingGuestSession)) {
      return {
        cartKey: "",
        customerId: null,
        customerEmail: null,
        guestSessionId: "",
        isNewGuestSession: false,
        invalidGuestCookie: true,
      };
    }

    return {
      cartKey: `guest_${existingGuestSession}`,
      customerId: null,
      customerEmail: null,
      guestSessionId: existingGuestSession,
      isNewGuestSession: false,
      invalidGuestCookie: false,
    };
  }

  const guestSessionId = `cart_sess_${crypto.randomUUID()}`;
  return {
    cartKey: `guest_${guestSessionId}`,
    customerId: null,
    customerEmail: null,
    guestSessionId,
    isNewGuestSession: true,
    invalidGuestCookie: false,
  };
}

/**
 * Normalizes cart totals according to pure WooCommerce values, active offers,
 * WooCommerce coupon restrictions, and customer usage rules.
 */
async function calculateWooCartTotals(
  items: CartItem[],
  customerId?: number | null,
  customerEmail?: string | null
) {
  const subtotalCents = (items || []).reduce((sum, item) => {
    if (!item || item.isFreeGift || item.unavailable) return sum;
    const price = item.selectedVariant?.price ?? item.product?.price ?? 0;
    return sum + Math.round(price * 100) * (item.quantity || 1);
  }, 0);
  const subtotal = Math.round(subtotalCents) / 100;

  const totalQuantity = (items || []).reduce(
    (sum, item) => (item && !item.isFreeGift && !item.unavailable ? sum + (item.quantity || 1) : sum),
    0
  );

  let discountTotal = 0;
  let appliedOffer = null;

  try {
    const config = await getHomepageConfig();
    const activeOffers = config.offers || [];

    const [{ couponsByCode, couponErrorsByCode, categories }, usage, orderCount] =
      await Promise.all([
        fetchOfferCouponsAndCategories(activeOffers, false),
        customerId && customerId > 0 ? getCustomerOfferUsage(customerId) : Promise.resolve({}),
        customerId && customerId > 0 ? getCustomerTotalOrderCount(customerId) : Promise.resolve(0),
      ]);

    const evaluation = evaluateCartDiscount(
      items,
      activeOffers,
      {
        customerId: customerId || null,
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
    discountTotal = evaluation.discountTotal;
    appliedOffer = evaluation.appliedOffer;
  } catch (err) {
    console.warn("[calculateWooCartTotals] Offer evaluation exception:", err);
  }

  const taxTotal = 0;
  const shippingTotal = 0;
  const totalCents = Math.max(0, subtotalCents - Math.round(discountTotal * 100));
  const total = Math.round(totalCents) / 100;

  return {
    subtotal,
    discountTotal,
    shippingTotal,
    taxTotal,
    total,
    totalQuantity,
    appliedOffer,
  };
}

/**
 * SERVER-SIDE CART ITEM NORMALIZER
 * Revalidates stored cart items against live WooCommerce product & variation price and stock status.
 */
async function normalizeCartItem(
  rawItem: any,
  productCache?: Map<string, Promise<Product | null>>
): Promise<CartItem> {
  const rawProductId = parseStrictNumericId(rawItem.productId || rawItem.product?.id) || "";
  const rawVarIdInput = rawItem.variationId ?? rawItem.selectedVariant?.wooVariationId ?? null;
  const rawVarId = rawVarIdInput;
  const parsedQty = Math.trunc(Number(rawItem.quantity) || MIN_CART_QUANTITY);
  const quantity = Math.min(MAX_CART_QUANTITY, Math.max(MIN_CART_QUANTITY, parsedQty));

  // Complimentary free gift item handling
  if (rawItem.isFreeGift) {
    const giftProduct: Product = rawItem.product || {
      id: rawProductId || "gift",
      slug: "free-gift",
      title: rawItem.freeGiftDetails?.giftTitle || "Complimentary Gift",
      type: "simple",
      hasVariations: false,
      tagline: "Free Gift",
      brand: "Shop-O-Holics",
      category: "accessories",
      categorySlugs: ["accessories"],
      categoryIds: [0],
      categories: [],
      primaryCategory: { id: 0, name: "Free Gift", slug: "free-gift" },
      categoryLabel: "Free Gift",
      lifestyle: ["work"],
      price: 0,
      rating: 5,
      reviewCount: 1,
      emiAvailable: true,
      freeDelivery: true,
      expressDelivery: true,
      featuredImage: rawItem.freeGiftDetails?.giftImage || "/images/logo-cropped.png",
      images: [rawItem.freeGiftDetails?.giftImage || "/images/logo-cropped.png"],
      description: "Complimentary luxury tech gift.",
      features: ["Complimentary Gift"],
      variants: [],
      specs: [],
      structuredInfo: { overview: "Complimentary Gift", keyFeatures: [] },
      inStock: true,
      stockStatus: "instock",
    };

    const giftVariant: ProductVariant = rawItem.selectedVariant || {
      id: `var-${giftProduct.id}`,
      sku: `SKU-GIFT-${giftProduct.id}`,
      name: giftProduct.title,
      colorName: "Standard",
      colorHex: "#8B0000",
      attributes: {},
      price: 0,
      image: giftProduct.featuredImage,
      inStock: true,
      stockStatus: "instock",
    };

    return {
      id: rawItem.id || `gift_${giftProduct.id}`,
      productId: String(giftProduct.id),
      variationId: null,
      product: giftProduct,
      selectedVariant: giftVariant,
      quantity,
      hasProtectionPlan: false,
      protectionPlanCost: 0,
      isFreeGift: true,
      freeGiftDetails: rawItem.freeGiftDetails,
      inStock: true,
      unavailable: false,
    };
  }

  let wooProduct: Product | null = null;
  if (rawProductId) {
    try {
      wooProduct = await getCachedWooProductById(rawProductId, productCache);
    } catch (err) {
      wooProduct = null;
    }
  }

  // Handle case where product no longer exists in WooCommerce catalog
  if (!wooProduct) {
    const fallbackProduct: Product = rawItem.product || {
      id: rawProductId || "unavailable",
      slug: "unavailable",
      title: rawItem.product?.title || "Product Currently Unavailable",
      type: "simple",
      hasVariations: false,
      tagline: "Unavailable",
      brand: "Shop-O-Holics",
      category: "accessories",
      categorySlugs: [],
      categoryIds: [],
      categories: [],
      primaryCategory: { id: 0, name: "Unavailable", slug: "unavailable" },
      categoryLabel: "Unavailable",
      lifestyle: ["work"],
      price: 0,
      rating: 0,
      reviewCount: 0,
      emiAvailable: false,
      freeDelivery: false,
      expressDelivery: false,
      featuredImage: rawItem.product?.featuredImage || "/images/logo-cropped.png",
      images: ["/images/logo-cropped.png"],
      description: "This item is currently unavailable.",
      features: [],
      variants: [],
      specs: [],
      structuredInfo: { overview: "Unavailable", keyFeatures: [] },
      inStock: false,
      stockStatus: "outofstock",
    };

    const fallbackVariant: ProductVariant = rawItem.selectedVariant || {
      id: `var-${fallbackProduct.id}`,
      sku: "UNAVAILABLE",
      name: "Unavailable Option",
      colorName: "Standard",
      colorHex: "#8B0000",
      attributes: {},
      price: 0,
      image: fallbackProduct.featuredImage,
      inStock: false,
      stockStatus: "outofstock",
    };

    return {
      id: rawItem.id || `${rawProductId || "item"}-unavailable`,
      productId: String(fallbackProduct.id),
      variationId: rawVarId,
      product: fallbackProduct,
      selectedVariant: fallbackVariant,
      quantity,
      hasProtectionPlan: Boolean(rawItem.hasProtectionPlan),
      protectionPlanCost: PROTECTION_PLAN_COST,
      selectedAttributes: rawItem.selectedAttributes || {},
      inStock: false,
      unavailable: true,
    };
  }

  // Revalidate live price & stock status
  const isVariableItem = wooProduct.type === "variable" || wooProduct.hasVariations;
  // Never let a parent product ID act as a variation ID on a simple product
  const resolvedNormalizedVarId =
    isVariableItem && rawVarIdInput ? Number(parseStrictNumericId(rawVarIdInput) || 0) || null : null;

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
      (typeof wooProduct.stockQuantity !== "number" || wooProduct.stockQuantity <= 0)
    );
  let liveStockStatusCode: "instock" | "outofstock" | "onbackorder" = wooProduct.stockStatus || (liveStockStatus ? "instock" : "outofstock");
  let liveManageStock = Boolean(wooProduct.manageStock);
  let liveStockQuantity: number | null = wooProduct.stockQuantity ?? null;
  let liveBackordersAllowed = Boolean(wooProduct.backordersAllowed);
  let liveSku = wooProduct.sku || `SKU-${wooProduct.id}`;
  let liveVarName = "Standard Edition";
  let liveOnSale = Boolean(wooProduct.onSale);
  let liveAttributes = rawItem.selectedAttributes || rawItem.selectedVariant?.attributes || {};

  if (resolvedNormalizedVarId && isVariableItem) {
    const existingVar = (wooProduct.variants || []).find(
      (v) =>
        String(v.wooVariationId) === String(resolvedNormalizedVarId) ||
        v.id === String(resolvedNormalizedVarId) ||
        v.id === `var-${resolvedNormalizedVarId}`
    );

    if (existingVar) {
      livePrice = existingVar.price;
      liveStockStatus = isVariantAvailable(existingVar);
      liveStockStatusCode = existingVar.stockStatus || (liveStockStatus ? "instock" : "outofstock");
      liveManageStock = Boolean(existingVar.manageStock);
      liveStockQuantity = existingVar.stockQuantity ?? null;
      liveBackordersAllowed = Boolean(existingVar.backordersAllowed);
      liveOnSale = typeof existingVar.onSale === "boolean" ? existingVar.onSale : liveOnSale;
      if (existingVar.image) liveImage = normalizeWordPressImageUrl(existingVar.image);
      if (existingVar.sku) liveSku = existingVar.sku;
      liveVarName = existingVar.name || "Selected Variation";
      if (existingVar.attributes && Object.keys(existingVar.attributes).length > 0) {
        liveAttributes = existingVar.attributes;
      }
    } else {
      try {
        let rawVar = await getWooVariationById(rawProductId, resolvedNormalizedVarId);
        if (!rawVar) {
          const rawVariations = await getWooProductVariations(rawProductId);
          rawVar = rawVariations.find((v) => String(v.id) === String(resolvedNormalizedVarId)) || null;
        }
        if (rawVar) {
          const avail = evaluateWooVariationAvailability(rawVar);
          livePrice = parseFloat(rawVar.price || rawVar.regular_price || String(wooProduct.price));
          liveStockStatus = avail.available;
          liveStockStatusCode = avail.stockStatus;
          liveManageStock = avail.manageStock;
          liveStockQuantity = avail.stockQuantity;
          liveBackordersAllowed = avail.backordersAllowed;
          liveOnSale = Boolean(rawVar.on_sale);
          if (rawVar.image?.src) liveImage = normalizeWordPressImageUrl(rawVar.image.src);
          if (rawVar.sku) liveSku = rawVar.sku;
          liveVarName = (rawVar.attributes || []).map((a: any) => a.option).join(" / ") || "Selected Variation";
        } else {
          liveStockStatus = false;
          liveStockStatusCode = "outofstock";
        }
      } catch (varErr) {
        console.warn(`[normalizeCartItem] Error fetching variation ${resolvedNormalizedVarId} for product ${rawProductId}:`, varErr);
      }
    }
  } else if (isVariableItem && !resolvedNormalizedVarId) {
    liveStockStatus = false;
    liveStockStatusCode = "outofstock";
  }

  const selectedVariant: ProductVariant = {
    id: isVariableItem && resolvedNormalizedVarId ? `var-${resolvedNormalizedVarId}` : `var-${wooProduct.id}-default`,
    wooVariationId: isVariableItem && resolvedNormalizedVarId ? Number(resolvedNormalizedVarId) : undefined,
    sku: liveSku,
    name: isVariableItem ? rawItem.selectedVariant?.name || liveVarName : "Standard Edition",
    colorName: rawItem.selectedVariant?.colorName || "Standard",
    colorHex: rawItem.selectedVariant?.colorHex || "#8B0000",
    storage: rawItem.selectedVariant?.storage || undefined,
    attributes: liveAttributes,
    price: livePrice,
    image: liveImage,
    inStock: liveStockStatus,
    stockStatus: liveStockStatus ? (liveStockStatusCode === "onbackorder" ? "onbackorder" : "instock") : "outofstock",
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
    stockStatus: selectedVariant.stockStatus,
  };

  return {
    id: rawItem.id || (isVariableItem && resolvedNormalizedVarId ? `${wooProduct.id}-var-${resolvedNormalizedVarId}` : `${wooProduct.id}-var-default`),
    productId: String(wooProduct.id),
    variationId: isVariableItem && resolvedNormalizedVarId ? resolvedNormalizedVarId : null,
    product: updatedProduct,
    selectedVariant,
    quantity,
    hasProtectionPlan: Boolean(rawItem.hasProtectionPlan),
    protectionPlanCost: PROTECTION_PLAN_COST,
    selectedAttributes: selectedVariant.attributes,
    inStock: liveStockStatus,
    unavailable: !liveStockStatus,
  };
}

/**
 * GET /api/cart - Fetch persistent customer or guest cart items and totals
 */
export async function GET() {
  try {
    const context = await resolveCartContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestCartResponse();
    }

    // Read persistent cart from Firestore
    const storedItems = await readCartFromFile(context.cartKey);

    const productCache = new Map<string, Promise<Product | null>>();
    // Normalize stored items to guarantee live prices & stock statuses
    const revalidatedItems = await Promise.all(
      storedItems.map((rawItem: any) => normalizeCartItem(rawItem, productCache))
    );

    const totals = await calculateWooCartTotals(
      revalidatedItems,
      context.customerId,
      context.customerEmail
    );

    const response = NextResponse.json({
      success: true,
      cartKey: context.cartKey,
      customerId: context.customerId,
      sessionId: context.guestSessionId || context.cartKey,
      items: revalidatedItems,
      totals,
    });

    if (context.isNewGuestSession && context.guestSessionId) {
      response.cookies.set(GUEST_SESSION_COOKIE_NAME, context.guestSessionId, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 30, // 30 days
      });
    }

    return response;
  } catch (error) {
    console.error("[API /api/cart GET Error]:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Unable to load your cart. Please try again.",
        items: [],
        totals: { subtotal: 0, discountTotal: 0, shippingTotal: 0, taxTotal: 0, total: 0, totalQuantity: 0 },
      },
      { status: 500 }
    );
  }
}

/**
 * POST /api/cart - Add item to cart with WooCommerce Product & Variation Resolution
 */
export async function POST(request: NextRequest) {
  try {
    const context = await resolveCartContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestCartResponse();
    }
    if (!context.customerId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to add items to your shopping bag." },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => null);
    const parsedBody = CartPostBodySchema.safeParse(body);
    if (!parsedBody.success) {
      return NextResponse.json(
        {
          success: false,
          message: parsedBody.error.issues[0]?.message || "Invalid cart payload.",
        },
        { status: 400 }
      );
    }

    const { quantity, selectedAttributes, isCardAdd } = parsedBody.data;
    const pId = parseStrictNumericId(parsedBody.data.productId ?? parsedBody.data.product?.id);
    if (!pId) {
      return NextResponse.json(
        { success: false, message: "Invalid product ID. Must be a positive integer." },
        { status: 400 }
      );
    }

    const rawVariationInput =
      parsedBody.data.variationId ?? parsedBody.data.selectedVariant?.wooVariationId ?? null;
    const safeRequestedVarId =
      rawVariationInput !== null && rawVariationInput !== undefined
        ? parseStrictNumericId(rawVariationInput)
        : null;
    if (
      rawVariationInput !== null &&
      rawVariationInput !== undefined &&
      !safeRequestedVarId
    ) {
      return NextResponse.json(
        { success: false, message: "Invalid variation ID. Must be a positive integer." },
        { status: 400 }
      );
    }

    // [SHOP-O-HOLICS CART DEBUG]
    console.log("[SHOP-O-HOLICS CART DEBUG]", {
      productId: pId,
      variationId: safeRequestedVarId,
      selectedAttributes: selectedAttributes || {},
      isCardAdd,
    });

    // 1. Fetch Authoritative WooCommerce Product
    let wooProduct: Product | null = null;
    try {
      wooProduct = await getWooProductById(pId);
    } catch (fetchErr: any) {
      console.error(`[WooCommerce Cart API] Failed to fetch product ${pId}:`, fetchErr);
      return NextResponse.json(
        { success: false, message: "Unable to verify product availability. Please try again." },
        { status: 500 }
      );
    }

    if (!wooProduct) {
      console.warn(`[WOOCOMMERCE CART VALIDATION] Product ${pId} not found in catalog.`);
      return NextResponse.json(
        { success: false, message: "Specified product could not be found in WooCommerce catalog." },
        { status: 404 }
      );
    }

    const productCache = new Map<string, Promise<Product | null>>();
    productCache.set(pId, Promise.resolve(wooProduct));

    const currentCartItems = await readCartFromFile(context.cartKey);
    const isVariableProduct = wooProduct.type === "variable" || wooProduct.hasVariations;
    let resolvedVariationId: number | null = safeRequestedVarId ? Number(safeRequestedVarId) : null;

    // 2. Resolve Variation for Variable Product
    let targetVariant: ProductVariant | null = null;

    if (isVariableProduct) {
      let chosenVariant: ProductVariant | null = null;

      if (resolvedVariationId) {
        if (hasRealVariationsLoaded(wooProduct)) {
          chosenVariant =
            wooProduct.variants.find((v) => Number(v.wooVariationId) === resolvedVariationId) || null;
        }
        if (!chosenVariant) {
          const rawVar = await getWooVariationById(pId, resolvedVariationId).catch(() => null);
          if (rawVar) {
            const avail = evaluateWooVariationAvailability(rawVar);
            const resolvedAttrs: Record<string, string> = {};
            (rawVar.attributes || []).forEach((a: any) => {
              if (a.name && a.option) resolvedAttrs[a.name] = a.option;
            });
            const colorAttr = (rawVar.attributes || []).find((a: any) => isColourAttribute(a.name));
            const storageAttr = (rawVar.attributes || []).find((a: any) =>
              /storage|capacity|ram|memory/i.test(a.name) || (/size/i.test(a.name) && /^\d+(GB|TB|MB)$/i.test(a.option))
            );
            chosenVariant = {
              id: `var-${rawVar.id}`,
              wooVariationId: rawVar.id,
              sku: rawVar.sku || wooProduct.sku || `SKU-${rawVar.id}`,
              name: (rawVar.attributes || []).map((a: any) => a.option).join(" / ") || "Selected Variation",
              colorName: colorAttr?.option || "Standard",
              colorHex: "#8B0000",
              storage: storageAttr?.option,
              attributes: resolvedAttrs,
              price: parseFloat(rawVar.price || rawVar.regular_price || String(wooProduct.price)),
              image: normalizeWordPressImageUrl(rawVar.image?.src) || wooProduct.featuredImage,
              inStock: avail.available,
              stockStatus: avail.stockStatus,
              status: avail.status,
              purchasable: avail.purchasable,
              onSale: Boolean(rawVar.on_sale),
              manageStock: avail.manageStock,
              stockQuantity: avail.stockQuantity,
              backordersAllowed: avail.backordersAllowed,
            };
          }
        }

        if (!chosenVariant) {
          return NextResponse.json(
            { success: false, message: "Selected product variation was not found." },
            { status: 400 }
          );
        }
      } else {
        const candidates = hasRealVariationsLoaded(wooProduct) ? wooProduct.variants : [];
        const validVariants = candidates.filter((v) => isVariantAvailable(v));

        if (
          selectedAttributes &&
          Object.keys(selectedAttributes).length > 0 &&
          wooProduct.attributeGroups &&
          wooProduct.attributeGroups.length > 0
        ) {
          const matchedByAttrs = candidates.filter((v) =>
            doesVariantMatchAttributes(v, wooProduct.attributeGroups!, selectedAttributes)
          );
          if (matchedByAttrs.length === 1) {
            chosenVariant = matchedByAttrs[0];
          }
        }

        if (!chosenVariant) {
          if (validVariants.length === 1) {
            chosenVariant = validVariants[0];
          } else if (validVariants.length > 1) {
            return NextResponse.json(
              {
                success: false,
                requireVariationSelection: true,
                message: "Please select product options before adding to bag.",
              },
              { status: 400 }
            );
          } else {
            return NextResponse.json(
              { success: false, message: "This product is currently out of stock." },
              { status: 400 }
            );
          }
        }
      }

      resolvedVariationId = chosenVariant.wooVariationId || null;
      if (!resolvedVariationId) {
        return NextResponse.json(
          { success: false, message: "This product variation is currently unavailable." },
          { status: 400 }
        );
      }

      const isVarAvailable = isVariantAvailable(chosenVariant, quantity);
      const compositeCheckId = `${pId}-var-${resolvedVariationId}`;
      const existingQty = Number(
        currentCartItems.find((i: any) => i.id === compositeCheckId)?.quantity || 0
      );
      const nextTotalQty = existingQty + quantity;

      if (
        chosenVariant.manageStock === true &&
        !chosenVariant.backordersAllowed &&
        chosenVariant.stockStatus !== "onbackorder" &&
        typeof chosenVariant.stockQuantity === "number" &&
        nextTotalQty > chosenVariant.stockQuantity
      ) {
        const msg =
          chosenVariant.stockQuantity <= 0
            ? "This product variation is currently out of stock."
            : `Only ${chosenVariant.stockQuantity} unit${chosenVariant.stockQuantity === 1 ? "" : "s"} available in stock.`;
        return NextResponse.json({ success: false, message: msg }, { status: 400 });
      }

      // [WOOCOMMERCE CART VALIDATION LOGGING]
      console.log("[WOOCOMMERCE CART VALIDATION]", {
        productId: pId,
        variationId: resolvedVariationId,
        productType: "variable",
        productStatus: chosenVariant.status || "publish",
        purchasable: chosenVariant.purchasable !== false,
        manageStock: chosenVariant.manageStock ?? false,
        stockStatus: chosenVariant.stockStatus || "instock",
        stockQuantity: chosenVariant.stockQuantity ?? null,
        resolvedPrice: chosenVariant.price,
        validationResult: isVarAvailable ? "SUCCESS" : "REJECTED",
        validationReason: isVarAvailable ? "Available in WooCommerce" : "Variation out of stock or unpurchasable",
      });

      if (!isVarAvailable) {
        return NextResponse.json(
          { success: false, message: "This product variation is currently out of stock." },
          { status: 400 }
        );
      }

      const authoritativeAttrs =
        chosenVariant.attributes && Object.keys(chosenVariant.attributes).length > 0
          ? { ...(selectedAttributes || {}), ...chosenVariant.attributes }
          : { ...(selectedAttributes || {}) };

      targetVariant = {
        ...chosenVariant,
        id: `var-${resolvedVariationId}`,
        wooVariationId: resolvedVariationId,
        attributes: authoritativeAttrs,
        inStock: true,
        stockStatus: chosenVariant.stockStatus === "onbackorder" ? "onbackorder" : "instock",
      };
    } else {
      // Simple Product Validation (never treat product ID as variation ID)
      resolvedVariationId = null;
      const compositeCheckId = `${pId}-var-default`;
      const existingQty = Number(
        currentCartItems.find((i: any) => i.id === compositeCheckId)?.quantity || 0
      );
      const nextTotalQty = existingQty + quantity;

      const isSimpleAvailable =
        wooProduct.purchasable !== false &&
        wooProduct.inStock !== false &&
        wooProduct.stockStatus !== "outofstock";

      if (
        wooProduct.manageStock === true &&
        !wooProduct.backordersAllowed &&
        wooProduct.stockStatus !== "onbackorder" &&
        typeof wooProduct.stockQuantity === "number" &&
        nextTotalQty > wooProduct.stockQuantity
      ) {
        const msg =
          wooProduct.stockQuantity <= 0
            ? "This product is currently out of stock."
            : `Only ${wooProduct.stockQuantity} unit${wooProduct.stockQuantity === 1 ? "" : "s"} available in stock.`;
        return NextResponse.json({ success: false, message: msg }, { status: 400 });
      }

      // [WOOCOMMERCE CART VALIDATION LOGGING]
      console.log("[WOOCOMMERCE CART VALIDATION]", {
        productId: pId,
        variationId: 0,
        productType: "simple",
        productStatus: wooProduct.status || "publish",
        purchasable: wooProduct.purchasable !== false,
        manageStock: wooProduct.manageStock ?? false,
        stockStatus: wooProduct.stockStatus || "instock",
        stockQuantity: wooProduct.stockQuantity ?? null,
        resolvedPrice: wooProduct.price,
        validationResult: isSimpleAvailable ? "SUCCESS" : "REJECTED",
        validationReason: isSimpleAvailable ? "Available in WooCommerce" : "Product out of stock",
      });

      if (!isSimpleAvailable) {
        return NextResponse.json(
          { success: false, message: "This product is currently out of stock." },
          { status: 400 }
        );
      }

      targetVariant = {
        id: `var-${pId}-default`,
        sku: wooProduct.sku || `SKU-${pId}`,
        name: wooProduct.title,
        colorName: "Standard",
        colorHex: "#8B0000",
        attributes: selectedAttributes || {},
        price: wooProduct.price,
        image: wooProduct.featuredImage,
        inStock: true,
        stockStatus: wooProduct.stockStatus === "onbackorder" ? "onbackorder" : "instock",
        purchasable: true,
        manageStock: wooProduct.manageStock,
        stockQuantity: wooProduct.stockQuantity,
        backordersAllowed: wooProduct.backordersAllowed,
      };
    }

    const compositeItemId = resolvedVariationId ? `${pId}-var-${resolvedVariationId}` : `${pId}-var-default`;

    const existingIndex = currentCartItems.findIndex((i: any) => i.id === compositeItemId);

    let updatedItems = [...currentCartItems];
    if (existingIndex > -1) {
      const nextQuantity = Number(updatedItems[existingIndex].quantity || 0) + quantity;
      if (nextQuantity > MAX_CART_QUANTITY) {
        return NextResponse.json(
          {
            success: false,
            message: `Quantity cannot exceed ${MAX_CART_QUANTITY} units per item.`,
          },
          { status: 400 }
        );
      }
      updatedItems[existingIndex].quantity = nextQuantity;
    } else {
      updatedItems.push({
        id: compositeItemId,
        productId: String(pId),
        variationId: resolvedVariationId || null,
        product: wooProduct,
        selectedVariant: targetVariant,
        quantity,
        hasProtectionPlan: false,
        protectionPlanCost: PROTECTION_PLAN_COST,
        sku: targetVariant.sku || targetVariant.id,
        selectedAttributes: targetVariant.attributes || {},
      });
    }

    // Auto-bundle complimentary gift if applicable
    const freeGiftBundle = getFreeGiftBundle(wooProduct);
    const existingGiftIndex = updatedItems.findIndex((i: any) => i.isFreeGift);

    if (freeGiftBundle) {
      const giftCartItem = createFreeGiftCartItem(wooProduct, targetVariant, freeGiftBundle, quantity);
      if (existingGiftIndex > -1) {
        updatedItems[existingGiftIndex] = giftCartItem;
      } else {
        updatedItems.push(giftCartItem);
      }
    }

    // Normalize all items server-side before writing to Firestore
    const normalizedItems = await Promise.all(
      updatedItems.map((rawItem: any) => normalizeCartItem(rawItem, productCache))
    );

    await writeCartToFile(context.cartKey, normalizedItems);

    const totals = await calculateWooCartTotals(
      normalizedItems,
      context.customerId,
      context.customerEmail
    );

    return NextResponse.json({
      success: true,
      cartKey: context.cartKey,
      items: normalizedItems,
      totals,
    });
  } catch (error: any) {
    console.error("[API /api/cart POST Exception]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to verify product availability. Please try again." },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/cart - Update cart item quantity or options
 */
export async function PUT(request: NextRequest) {
  try {
    const context = await resolveCartContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestCartResponse();
    }
    if (!context.customerId && !context.guestSessionId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to modify shopping bag." },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => null);
    const parsedPut = CartPutBodySchema.safeParse(body);
    if (!parsedPut.success) {
      return NextResponse.json(
        {
          success: false,
          message: parsedPut.error.issues[0]?.message || "Invalid cart update payload.",
        },
        { status: 400 }
      );
    }

    const { itemId, quantity, hasProtectionPlan } = parsedPut.data;

    const currentCartItems = await readCartFromFile(context.cartKey);
    const targetIndex = currentCartItems.findIndex((i: any) => i.id === itemId);

    if (targetIndex === -1) {
      return NextResponse.json({ success: false, message: "Cart item not found" }, { status: 404 });
    }

    let updatedItems = [...currentCartItems];

    if (quantity !== undefined) {
      updatedItems[targetIndex].quantity = quantity;
    }

    if (hasProtectionPlan !== undefined && updatedItems[targetIndex]) {
      updatedItems[targetIndex].hasProtectionPlan = hasProtectionPlan;
      updatedItems[targetIndex].protectionPlanCost = PROTECTION_PLAN_COST;
    }

    const productCache = new Map<string, Promise<Product | null>>();
    const normalizedItems = await Promise.all(
      updatedItems.map((rawItem: any) => normalizeCartItem(rawItem, productCache))
    );

    if (quantity !== undefined) {
      const updatedTarget = normalizedItems.find((i) => i.id === itemId);
      if (
        updatedTarget &&
        updatedTarget.selectedVariant?.manageStock === true &&
        !updatedTarget.selectedVariant?.backordersAllowed &&
        updatedTarget.selectedVariant?.stockStatus !== "onbackorder" &&
        typeof updatedTarget.selectedVariant?.stockQuantity === "number" &&
        quantity > updatedTarget.selectedVariant.stockQuantity
      ) {
        const stockQty = updatedTarget.selectedVariant.stockQuantity;
        return NextResponse.json(
          {
            success: false,
            message:
              stockQty <= 0
                ? "This product is currently out of stock."
                : `Only ${stockQty} unit${stockQty === 1 ? "" : "s"} available in stock.`,
          },
          { status: 400 }
        );
      }
    }

    await writeCartToFile(context.cartKey, normalizedItems);
    const totals = await calculateWooCartTotals(
      normalizedItems,
      context.customerId,
      context.customerEmail
    );

    return NextResponse.json(
      {
        success: true,
        items: normalizedItems,
        totals,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
      }
    );
  } catch (error) {
    console.error("[API /api/cart PUT Error]:", error);
    return NextResponse.json({ success: false, message: "Failed to update cart" }, { status: 500 });
  }
}

/**
 * DELETE /api/cart - Remove single item or clear entire cart
 */
export async function DELETE(request: NextRequest) {
  try {
    const context = await resolveCartContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestCartResponse();
    }
    if (!context.customerId && !context.guestSessionId) {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to modify shopping bag." },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const itemId = searchParams.get("itemId");
    const clearAll = searchParams.get("clear") === "true";

    if (clearAll) {
      await writeCartToFile(context.cartKey, []);
      return NextResponse.json(
        {
          success: true,
          items: [],
          totals: { subtotal: 0, discountTotal: 0, shippingTotal: 0, taxTotal: 0, total: 0, totalQuantity: 0 },
        },
        {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          },
        }
      );
    }

    if (!itemId) {
      return NextResponse.json({ success: false, message: "Missing item ID" }, { status: 400 });
    }

    const currentCartItems = await readCartFromFile(context.cartKey);
    const targetItem = currentCartItems.find((i: any) => i.id === itemId);

    let updatedItems = currentCartItems.filter((i: any) => i.id !== itemId);

    // If removed item was associated with a free gift bundle, remove gift item too if no eligible items remain
    if (targetItem) {
      const remainingNonGiftItems = updatedItems.filter((i: any) => !i.isFreeGift);
      if (remainingNonGiftItems.length === 0) {
        updatedItems = [];
      }
    }

    const productCache = new Map<string, Promise<Product | null>>();
    const normalizedItems = await Promise.all(
      updatedItems.map((rawItem: any) => normalizeCartItem(rawItem, productCache))
    );

    await writeCartToFile(context.cartKey, normalizedItems);
    const totals = await calculateWooCartTotals(
      normalizedItems,
      context.customerId,
      context.customerEmail
    );

    return NextResponse.json(
      {
        success: true,
        items: normalizedItems,
        totals,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
      }
    );
  } catch (error) {
    console.error("[API /api/cart DELETE Error]:", error);
    return NextResponse.json({ success: false, message: "Failed to remove cart item" }, { status: 500 });
  }
}
