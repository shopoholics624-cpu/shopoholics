import { CartItem, AppliedCartOffer } from "@/types/cart";
import { HomepageOffer } from "@/types/homepage";
import { WooCategory, WooCoupon } from "@/types/woocommerce";

export interface CustomerEvaluationContext {
  customerId?: number | null;
  email?: string | null;
  totalOrderCount?: number;
  usedOffers?: Record<string, { usedCount: number }>;
}

export interface DiscountEvaluationOptions {
  couponsByCode?: Record<string, WooCoupon | null>;
  couponErrorsByCode?: Record<string, boolean>;
  categories?: WooCategory[];
  now?: number;
}

export interface DiscountEvaluationResult {
  discountTotal: number;
  appliedOffer: AppliedCartOffer | null;
  eligibleItemIds: string[];
  couponVerificationError?: boolean;
}

function roundToCents(amount: number): number {
  return Math.round((Number(amount) || 0) * 100);
}

function centsToRupees(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Checks if an offer is currently active according to its enabled status and schedule.
 */
export function isOfferActive(offer: HomepageOffer, now = Date.now()): boolean {
  if (!offer || !offer.isEnabled) return false;

  if (offer.startDate) {
    const startTime = new Date(offer.startDate).getTime();
    if (!isNaN(startTime) && now < startTime) {
      return false;
    }
  }

  if (offer.expiryDate) {
    const expiryTime = new Date(offer.expiryDate).getTime();
    if (!isNaN(expiryTime) && now > expiryTime) {
      return false;
    }
  }

  return true;
}

/**
 * Validates whether the customer account is eligible for the offer based on its usage rule.
 */
export function isOfferEligibleForCustomer(
  offer: HomepageOffer,
  context?: CustomerEvaluationContext
): boolean {
  if (!offer || !offer.isEnabled) return false;

  const usageRule = offer.usageRule || "unlimited";

  if (usageRule === "unlimited" || usageRule === "once_per_order") {
    return true;
  }

  // Account-restricted rules require authenticated customer account
  if (!context || !context.customerId || context.customerId <= 0) {
    return false;
  }

  if (usageRule === "first_order_only") {
    const orderCount = context.totalOrderCount ?? 0;
    if (orderCount > 0) return false;
    const usage = context.usedOffers?.[offer.id];
    if (usage && (usage.usedCount || 0) > 0) return false;
    return true;
  }

  if (usageRule === "once_per_customer") {
    const usage = context.usedOffers?.[offer.id];
    if (usage && (usage.usedCount || 0) > 0) return false;
    return true;
  }

  return true;
}

export interface CategoryHierarchyLookup {
  ancestorsById: Map<number, number[]>;
  idsBySlug: Map<string, number>;
  idsByName: Map<string, number>;
}

/**
 * Builds category parent-chain lookup tables from WooCommerce categories.
 */
export function buildCategoryHierarchyLookup(categories?: WooCategory[]): CategoryHierarchyLookup {
  const parentById = new Map<number, number>();
  const idsBySlug = new Map<string, number>();
  const idsByName = new Map<string, number>();

  (categories || []).forEach((c) => {
    if (typeof c.id === "number" && c.id > 0) {
      parentById.set(c.id, typeof c.parent === "number" ? c.parent : 0);
      if (c.slug) idsBySlug.set(c.slug.trim().toLowerCase(), c.id);
      if (c.name) idsByName.set(c.name.trim().toLowerCase(), c.id);
    }
  });

  const ancestorsById = new Map<number, number[]>();
  for (const catId of parentById.keys()) {
    const visited = new Set<number>();
    const chain: number[] = [];
    let current: number | undefined = catId;
    while (current && current > 0 && !visited.has(current)) {
      visited.add(current);
      chain.push(current);
      current = parentById.get(current);
    }
    ancestorsById.set(catId, chain);
  }

  return { ancestorsById, idsBySlug, idsByName };
}

/**
 * Expands a cart item's category IDs to include all ancestor categories (matching WooCommerce wc_get_product_cat_ids).
 */
function getItemCategoryAndAncestorIds(item: CartItem, lookup?: CategoryHierarchyLookup): number[] {
  const product = item.product || ({} as any);
  const rawIds = new Set<number>();

  if (Array.isArray(product.categoryIds)) {
    product.categoryIds.forEach((id: number) => {
      if (typeof id === "number" && id > 0) rawIds.add(id);
    });
  }
  if (Array.isArray(product.categories)) {
    product.categories.forEach((c: any) => {
      if (c && typeof c.id === "number" && c.id > 0) rawIds.add(c.id);
    });
  }

  if (!lookup || lookup.ancestorsById.size === 0) {
    return Array.from(rawIds);
  }

  const expanded = new Set<number>(rawIds);
  for (const catId of rawIds) {
    const chain = lookup.ancestorsById.get(catId);
    if (chain) {
      chain.forEach((ancId) => expanded.add(ancId));
    }
  }
  return Array.from(expanded);
}

function getCouponBrandLists(coupon: WooCoupon): {
  productBrands: number[];
  excludeProductBrands: number[];
} {
  const productBrands: number[] = [];
  const excludeProductBrands: number[] = [];
  const metaList = Array.isArray(coupon.meta_data) ? coupon.meta_data : [];

  for (const m of metaList) {
    if (!m || !Array.isArray(m.value)) continue;
    if (m.key === "product_brands") {
      m.value.forEach((v: any) => {
        const n = Number(v);
        if (Number.isInteger(n) && n > 0) productBrands.push(n);
      });
    } else if (m.key === "exclude_product_brands") {
      m.value.forEach((v: any) => {
        const n = Number(v);
        if (Number.isInteger(n) && n > 0) excludeProductBrands.push(n);
      });
    }
  }

  return { productBrands, excludeProductBrands };
}

function matchesWooEmailPattern(email: string, pattern: string): boolean {
  const normEmail = email.trim().toLowerCase();
  const normPattern = pattern.trim().toLowerCase();
  if (!normPattern) return false;
  if (!normPattern.includes("*")) return normEmail === normPattern;

  const escaped = normPattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`, "i").test(normEmail);
}

/**
 * Validates cart-level and customer-level restrictions configured on a WooCommerce coupon.
 */
export function isWooCouponValidForCart(
  coupon: WooCoupon,
  cartSubtotalCents: number,
  customerContext?: CustomerEvaluationContext,
  now = Date.now()
): boolean {
  if (!coupon || coupon.status !== "publish") return false;

  // Expiration check
  const rawExpiry = coupon.date_expires_gmt
    ? `${coupon.date_expires_gmt.replace(/Z$/, "")}Z`
    : coupon.date_expires;
  if (rawExpiry) {
    const expiryMs = new Date(rawExpiry).getTime();
    if (!isNaN(expiryMs) && now >= expiryMs) {
      return false;
    }
  }

  // Global usage limit
  if (
    typeof coupon.usage_limit === "number" &&
    coupon.usage_limit > 0 &&
    (coupon.usage_count ?? 0) >= coupon.usage_limit
  ) {
    return false;
  }

  // Per-user usage limit (WooCommerce stores customer IDs and emails in used_by)
  if (typeof coupon.usage_limit_per_user === "number" && coupon.usage_limit_per_user > 0) {
    const customerIdStr =
      customerContext?.customerId && customerContext.customerId > 0
        ? String(customerContext.customerId)
        : null;
    const customerEmail = customerContext?.email ? customerContext.email.trim().toLowerCase() : null;

    if (!customerIdStr && !customerEmail) {
      return false;
    }

    const usedByList = Array.isArray(coupon.used_by) ? coupon.used_by : [];
    let userUseCount = 0;
    for (const entry of usedByList) {
      const val = String(entry).trim().toLowerCase();
      if ((customerIdStr && val === customerIdStr) || (customerEmail && val === customerEmail)) {
        userUseCount++;
      }
    }

    if (userUseCount >= coupon.usage_limit_per_user) {
      return false;
    }
  }

  // Email restrictions
  if (Array.isArray(coupon.email_restrictions) && coupon.email_restrictions.length > 0) {
    const customerEmail = customerContext?.email?.trim();
    if (!customerEmail) return false;
    const allowed = coupon.email_restrictions.some((pat) => matchesWooEmailPattern(customerEmail, pat));
    if (!allowed) return false;
  }

  // Minimum / maximum spend against full cart subtotal
  const minAmt = parseFloat(coupon.minimum_amount || "0");
  if (Number.isFinite(minAmt) && minAmt > 0 && cartSubtotalCents < roundToCents(minAmt)) {
    return false;
  }

  const maxAmt = parseFloat(coupon.maximum_amount || "0");
  if (Number.isFinite(maxAmt) && maxAmt > 0 && cartSubtotalCents > roundToCents(maxAmt)) {
    return false;
  }

  return true;
}

/**
 * Checks whether a single cart item satisfies all product/variation/category/brand/sale restrictions on a WooCommerce coupon.
 */
export function isItemEligibleForWooCoupon(
  item: CartItem,
  coupon: WooCoupon,
  categoryLookup?: CategoryHierarchyLookup
): boolean {
  if (!item || item.isFreeGift || item.unavailable) return false;

  const product = item.product || ({} as any);
  const variant = item.selectedVariant || ({} as any);

  const productIdNum = Number(String(item.productId || product.id || "").replace(/\D/g, "")) || 0;
  const variationIdNum = Number(String(item.variationId || variant.wooVariationId || "").replace(/\D/g, "")) || 0;
  const itemIds = [productIdNum, variationIdNum].filter((id) => id > 0);

  // 1. Sale item exclusion (authoritative WooCommerce exclude_sale_items)
  if (coupon.exclude_sale_items === true) {
    const isVariantOnSale =
      variant && typeof variant.onSale === "boolean"
        ? variant.onSale
        : Boolean(
            variant?.originalPrice &&
              typeof variant.price === "number" &&
              variant.originalPrice > variant.price
          );
    const isProductOnSale =
      typeof product.onSale === "boolean"
        ? product.onSale
        : Boolean(
            product.originalPrice &&
              typeof product.price === "number" &&
              product.originalPrice > product.price
          );
    const isItemOnSale = variationIdNum > 0 ? isVariantOnSale : isProductOnSale;
    if (isItemOnSale) {
      return false;
    }
  }

  // 2. Explicit excluded products / variations
  const excludedIds = Array.isArray(coupon.excluded_product_ids)
    ? coupon.excluded_product_ids.map(Number)
    : [];
  if (excludedIds.length > 0 && itemIds.some((id) => excludedIds.includes(id))) {
    return false;
  }

  // 3. Excluded categories (using wc_get_product_cat_ids ancestor expansion)
  const itemExpandedCatIds = getItemCategoryAndAncestorIds(item, categoryLookup);
  const excludedCatIds = Array.isArray(coupon.excluded_product_categories)
    ? coupon.excluded_product_categories.map(Number)
    : [];
  if (
    excludedCatIds.length > 0 &&
    itemExpandedCatIds.some((catId) => excludedCatIds.includes(catId))
  ) {
    return false;
  }

  // 4. Excluded brands
  const itemBrandIds = Array.isArray(product.brandIds) ? product.brandIds.map(Number) : [];
  const { productBrands, excludeProductBrands } = getCouponBrandLists(coupon);
  if (
    excludeProductBrands.length > 0 &&
    itemBrandIds.some((bId) => excludeProductBrands.includes(bId))
  ) {
    return false;
  }

  // 5. Inclusion rules (if any product_ids, product_categories, or product_brands are configured)
  const allowedProductIds = Array.isArray(coupon.product_ids) ? coupon.product_ids.map(Number) : [];
  const allowedCatIds = Array.isArray(coupon.product_categories)
    ? coupon.product_categories.map(Number)
    : [];

  const hasInclusionRestrictions =
    allowedProductIds.length > 0 || allowedCatIds.length > 0 || productBrands.length > 0;

  if (!hasInclusionRestrictions) {
    return true;
  }

  const matchesProduct = allowedProductIds.length > 0 && itemIds.some((id) => allowedProductIds.includes(id));
  const matchesCategory =
    allowedCatIds.length > 0 && itemExpandedCatIds.some((catId) => allowedCatIds.includes(catId));
  const matchesBrand =
    productBrands.length > 0 && itemBrandIds.some((bId) => productBrands.includes(bId));

  return matchesProduct || matchesCategory || matchesBrand;
}

/**
 * Determines if a specific cart item is eligible for the given Firestore offer (including hierarchy-aware category matching).
 */
export function isItemEligibleForOffer(
  item: CartItem,
  offer: HomepageOffer,
  categoryLookup?: CategoryHierarchyLookup
): boolean {
  if (!item || item.isFreeGift || item.unavailable) return false;

  const applyTo: "entire_store" | "category" | "products" =
    offer.applyTo ||
    ((offer.targetProductIds && offer.targetProductIds.length > 0) || offer.targetProduct
      ? "products"
      : offer.targetCategory
      ? "category"
      : "entire_store");

  if (applyTo === "entire_store") {
    return true;
  }

  if (applyTo === "category") {
    if (!offer.targetCategory) return true; // Entire store fallback
    const targetSlug = offer.targetCategory.trim().toLowerCase();

    const product = item.product || {};
    const itemCatSlug = (product.category || "").toLowerCase();
    const itemCatLabel = (product.categoryLabel || "").toLowerCase();
    const itemCategorySlugs = (product.categorySlugs || []).map((s: string) => String(s).toLowerCase());
    const itemCategories = (product.categories || []).map((c: any) =>
      String(c.slug || c.name || "").toLowerCase()
    );

    if (
      itemCatSlug === targetSlug ||
      itemCatLabel === targetSlug ||
      itemCategorySlugs.includes(targetSlug) ||
      itemCategories.includes(targetSlug)
    ) {
      return true;
    }

    // Match ancestor category IDs (e.g. headphones-earphones -> parent mobile-accessories)
    if (categoryLookup) {
      const targetCatId =
        categoryLookup.idsBySlug.get(targetSlug) || categoryLookup.idsByName.get(targetSlug);
      if (targetCatId) {
        const expandedCatIds = getItemCategoryAndAncestorIds(item, categoryLookup);
        if (expandedCatIds.includes(targetCatId)) {
          return true;
        }
      }
    }

    return false;
  }

  if (applyTo === "products") {
    const targetIds = (offer.targetProductIds || []).map((id) => Number(id));
    const targetSlug = (offer.targetProduct || "").trim().toLowerCase();

    const rawItemId = item.productId || item.product?.id || item.id || "";
    const cleanId = Number(String(rawItemId).replace(/\D/g, ""));
    const itemSlug = (item.product?.slug || "").trim().toLowerCase();

    const matchesId = !isNaN(cleanId) && cleanId > 0 && targetIds.includes(cleanId);
    const matchesSlug = Boolean(targetSlug && itemSlug === targetSlug);

    return matchesId || matchesSlug;
  }

  return false;
}

/**
 * Computes discount in integer paise matching WooCommerce's per-line rounding and item limits.
 */
function calculateWooAccurateDiscountCents(
  eligibleItems: CartItem[],
  discountType: "percent" | "fixed" | "fixed_cart" | "fixed_product",
  discountAmount: number,
  maxItemsLimit: number | null
): { discountCents: number; discountedUnitCount: number } {
  if (eligibleItems.length === 0) {
    return { discountCents: 0, discountedUnitCount: 0 };
  }

  // Sort eligible items descending by unit price (matches WC_Discounts sorting behavior)
  const sortedItems = [...eligibleItems]
    .map((item) => ({
      item,
      unitCents: roundToCents(item.selectedVariant?.price ?? item.product?.price ?? 0),
      qty: Math.max(1, Math.trunc(Number(item.quantity) || 1)),
    }))
    .filter((entry) => entry.unitCents > 0)
    .sort((a, b) => b.unitCents - a.unitCents);

  if (sortedItems.length === 0) {
    return { discountCents: 0, discountedUnitCount: 0 };
  }

  if (discountType === "fixed" || discountType === "fixed_cart") {
    const eligibleSubtotalCents = sortedItems.reduce(
      (sum, entry) => sum + entry.unitCents * entry.qty,
      0
    );
    const fixedCents = Math.max(0, roundToCents(discountAmount));
    const totalUnits = sortedItems.reduce((sum, entry) => sum + entry.qty, 0);
    return {
      discountCents: Math.min(eligibleSubtotalCents, fixedCents),
      discountedUnitCount: totalUnits,
    };
  }

  let remainingLimit =
    maxItemsLimit !== null && maxItemsLimit > 0 ? maxItemsLimit : Number.POSITIVE_INFINITY;
  let totalDiscountCents = 0;
  let discountedUnitCount = 0;

  if (discountType === "percent") {
    const pct = Math.max(0, Math.min(100, Number(discountAmount) || 0));
    for (const entry of sortedItems) {
      if (remainingLimit <= 0) break;
      const applyQty = Math.min(entry.qty, remainingLimit);
      const applyingSubtotalCents = entry.unitCents * applyQty;
      const itemDiscountCents = Math.min(
        applyingSubtotalCents,
        Math.round(applyingSubtotalCents * (pct / 100))
      );
      totalDiscountCents += itemDiscountCents;
      discountedUnitCount += applyQty;
      remainingLimit -= applyQty;
    }
    return { discountCents: totalDiscountCents, discountedUnitCount };
  }

  // fixed_product
  const fixedPerUnitCents = Math.max(0, roundToCents(discountAmount));
  for (const entry of sortedItems) {
    if (remainingLimit <= 0) break;
    const applyQty = Math.min(entry.qty, remainingLimit);
    const perUnitDisc = Math.min(entry.unitCents, fixedPerUnitCents);
    totalDiscountCents += perUnitDisc * applyQty;
    discountedUnitCount += applyQty;
    remainingLimit -= applyQty;
  }

  return { discountCents: totalDiscountCents, discountedUnitCount };
}

/**
 * Universal evaluation of cart discount reconciling Firestore promotional offers
 * with live WooCommerce coupon restrictions, sale exclusions, category hierarchy, and rounding.
 */
export function evaluateCartDiscount(
  items: CartItem[],
  offers: HomepageOffer[],
  customerContext?: CustomerEvaluationContext,
  preferredCode?: string,
  options?: DiscountEvaluationOptions
): DiscountEvaluationResult {
  const now = options?.now ?? Date.now();
  const activeOffers = (offers || []).filter(
    (o) => isOfferActive(o, now) && isOfferEligibleForCustomer(o, customerContext)
  );

  if (!items || items.length === 0 || activeOffers.length === 0) {
    return { discountTotal: 0, appliedOffer: null, eligibleItemIds: [] };
  }

  const nonGiftSubtotalCents = items.reduce((sum, item) => {
    if (!item || item.isFreeGift || item.unavailable) return sum;
    const priceCents = roundToCents(item.selectedVariant?.price ?? item.product?.price ?? 0);
    return sum + priceCents * Math.max(1, Number(item.quantity) || 1);
  }, 0);

  const categoryLookup = options?.categories
    ? buildCategoryHierarchyLookup(options.categories)
    : undefined;

  let candidates = activeOffers;
  if (preferredCode && preferredCode.trim()) {
    const codeMatch = activeOffers.find(
      (o) => o.code && o.code.trim().toUpperCase() === preferredCode.trim().toUpperCase()
    );
    if (codeMatch) {
      candidates = [codeMatch];
    }
  }

  let bestResult: DiscountEvaluationResult = {
    discountTotal: 0,
    appliedOffer: null,
    eligibleItemIds: [],
  };
  let couponVerificationError = false;

  for (const offer of candidates) {
    const cleanCode = (offer.code || "").trim().toUpperCase();
    const hasCouponDirectory = Boolean(options?.couponsByCode);

    let wooCoupon: WooCoupon | null = null;
    if (hasCouponDirectory) {
      if (!cleanCode) {
        // An offer without a backing WooCommerce coupon code cannot be sent as a coupon
        continue;
      }
      if (options?.couponErrorsByCode?.[cleanCode]) {
        couponVerificationError = true;
        continue;
      }
      wooCoupon = options?.couponsByCode?.[cleanCode] ?? null;
      if (!wooCoupon) {
        // Coupon does not exist in WooCommerce: do not fake discount
        continue;
      }
      if (!isWooCouponValidForCart(wooCoupon, nonGiftSubtotalCents, customerContext, now)) {
        continue;
      }
    }

    const eligibleItems = items.filter((item) => {
      if (!isItemEligibleForOffer(item, offer, categoryLookup)) return false;
      if (wooCoupon && !isItemEligibleForWooCoupon(item, wooCoupon, categoryLookup)) return false;
      return true;
    });

    if (eligibleItems.length === 0) continue;

    // When backed by a live WooCommerce coupon, honor WooCommerce's discount type, amount, and item cap
    // so Next.js totals ALWAYS agree with WooCommerce order totals.
    const effectiveDiscountType: "percent" | "fixed" | "fixed_cart" | "fixed_product" = wooCoupon
      ? wooCoupon.discount_type === "percent"
        ? "percent"
        : wooCoupon.discount_type === "fixed_product"
        ? "fixed_product"
        : "fixed_cart"
      : offer.discountType;

    const effectiveDiscountAmount = wooCoupon
      ? parseFloat(wooCoupon.amount || String(offer.discountAmount || 0))
      : Number(offer.discountAmount) || 0;

    const effectiveMaxQty = wooCoupon
      ? wooCoupon.limit_usage_to_x_items && wooCoupon.limit_usage_to_x_items > 0
        ? wooCoupon.limit_usage_to_x_items
        : null
      : offer.maxEligibleQuantity && offer.maxEligibleQuantity > 0
      ? offer.maxEligibleQuantity
      : null;

    const { discountCents, discountedUnitCount } = calculateWooAccurateDiscountCents(
      eligibleItems,
      effectiveDiscountType,
      effectiveDiscountAmount,
      effectiveMaxQty
    );

    if (discountCents <= 0) continue;

    const discountRupees = centsToRupees(discountCents);

    if (discountRupees > bestResult.discountTotal) {
      const applyTo =
        offer.applyTo ||
        ((offer.targetProductIds && offer.targetProductIds.length > 0) || offer.targetProduct
          ? "products"
          : offer.targetCategory
          ? "category"
          : "entire_store");

      bestResult = {
        discountTotal: discountRupees,
        eligibleItemIds: eligibleItems.map((i) => i.id),
        appliedOffer: {
          id: offer.id,
          title: offer.title,
          code: wooCoupon ? wooCoupon.code.toUpperCase() : offer.code,
          discountType: effectiveDiscountType === "percent" ? "percent" : "fixed",
          discountAmount: effectiveDiscountAmount,
          applyTo,
          targetCategory: offer.targetCategory,
          targetProductIds: offer.targetProductIds,
          usageRule: offer.usageRule || "unlimited",
          maxEligibleQuantity: effectiveMaxQty,
          calculatedDiscount: discountRupees,
          eligibleItemsCount: discountedUnitCount,
          description:
            offer.tagline ||
            `${effectiveDiscountAmount}${effectiveDiscountType === "percent" ? "%" : "₹"} OFF`,
        },
      };
    }
  }

  return {
    ...bestResult,
    ...(couponVerificationError ? { couponVerificationError: true } : {}),
  };
}
