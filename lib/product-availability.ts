import { Product, ProductAttributeGroup, ProductVariant } from "@/types/product";
import { WooProduct, WooProductVariation } from "@/types/woocommerce";
import { formatVariationAttributeLabel, getColorHex, isColourAttribute } from "@/lib/attribute-utils";
import { normalizeWordPressImageUrl } from "@/lib/utils";

export interface WooAvailabilityResult {
  available: boolean;
  stockStatus: "instock" | "outofstock" | "onbackorder";
  manageStock: boolean;
  stockQuantity: number | null;
  backordersAllowed: boolean;
  purchasable: boolean;
  status: "draft" | "pending" | "private" | "publish";
}

interface VariationFetchCacheEntry {
  expiresAt: number;
  promise: Promise<WooProductVariation[]>;
}

const VARIATION_CACHE_TTL_MS = 60_000;
const clientVariationCache = new Map<string, VariationFetchCacheEntry>();

/**
 * Checks whether WooCommerce allows backorders for a product or variation.
 */
export function isWooBackorderAllowed(entity: {
  backorders?: string;
  backorders_allowed?: boolean;
  stock_status?: string;
}): boolean {
  return (
    entity.backorders_allowed === true ||
    entity.backorders === "yes" ||
    entity.backorders === "notify" ||
    entity.stock_status === "onbackorder"
  );
}

/**
 * Evaluates whether a raw WooCommerce simple product is genuinely published, purchasable, and in stock.
 */
export function evaluateWooSimpleAvailability(
  woo: Pick<
    WooProduct,
    "status" | "purchasable" | "stock_status" | "manage_stock" | "stock_quantity" | "backorders" | "backorders_allowed" | "price" | "regular_price"
  >,
  requestedQuantity = 1
): WooAvailabilityResult {
  const status = woo.status || "publish";
  const isPublished = status === "publish";
  const hasPrice =
    (woo.price !== undefined && woo.price !== "" && !Number.isNaN(Number(woo.price))) ||
    (woo.regular_price !== undefined && woo.regular_price !== "" && !Number.isNaN(Number(woo.regular_price)));
  const purchasable = woo.purchasable !== false && hasPrice;
  const manageStock = woo.manage_stock === true;
  const stockQuantity = typeof woo.stock_quantity === "number" ? woo.stock_quantity : null;
  const backordersAllowed = isWooBackorderAllowed(woo);
  const rawStockStatus = woo.stock_status || "instock";

  let available = isPublished && purchasable && rawStockStatus !== "outofstock";

  if (available && manageStock) {
    if (stockQuantity === null || stockQuantity < requestedQuantity) {
      available = backordersAllowed;
    }
  }

  const effectiveStockStatus: "instock" | "outofstock" | "onbackorder" = !available
    ? "outofstock"
    : rawStockStatus === "onbackorder" || (manageStock && (stockQuantity === null || stockQuantity <= 0) && backordersAllowed)
    ? "onbackorder"
    : "instock";

  return {
    available,
    stockStatus: effectiveStockStatus,
    manageStock,
    stockQuantity,
    backordersAllowed,
    purchasable,
    status,
  };
}

/**
 * Evaluates whether an individual WooCommerce variation is genuinely published, purchasable, and available.
 */
export function evaluateWooVariationAvailability(
  variation: WooProductVariation,
  parentWoo?: Pick<WooProduct, "status" | "manage_stock" | "stock_quantity" | "backorders" | "backorders_allowed">,
  requestedQuantity = 1
): WooAvailabilityResult {
  const parentStatus = parentWoo?.status || "publish";
  const varStatus = variation.status || "publish";
  const isPublished = parentStatus === "publish" && varStatus === "publish";

  const hasPrice =
    (variation.price !== undefined && variation.price !== "" && !Number.isNaN(Number(variation.price))) ||
    (variation.regular_price !== undefined &&
      variation.regular_price !== "" &&
      !Number.isNaN(Number(variation.regular_price)));
  const purchasable = variation.purchasable !== false && hasPrice;

  const inheritsParentStock = variation.manage_stock === "parent" && Boolean(parentWoo);
  const manageStock = inheritsParentStock
    ? parentWoo?.manage_stock === true
    : variation.manage_stock === true;
  const stockQuantity = inheritsParentStock
    ? typeof parentWoo?.stock_quantity === "number"
      ? parentWoo.stock_quantity
      : null
    : typeof variation.stock_quantity === "number"
    ? variation.stock_quantity
    : null;
  const backordersAllowed = inheritsParentStock
    ? isWooBackorderAllowed({ ...parentWoo, stock_status: variation.stock_status })
    : isWooBackorderAllowed(variation);

  const rawStockStatus = variation.stock_status || "instock";
  let available = isPublished && purchasable && rawStockStatus !== "outofstock";

  if (available && manageStock) {
    if (stockQuantity === null || stockQuantity < requestedQuantity) {
      available = backordersAllowed;
    }
  }

  const effectiveStockStatus: "instock" | "outofstock" | "onbackorder" = !available
    ? "outofstock"
    : rawStockStatus === "onbackorder" || (manageStock && (stockQuantity === null || stockQuantity <= 0) && backordersAllowed)
    ? "onbackorder"
    : "instock";

  return {
    available,
    stockStatus: effectiveStockStatus,
    manageStock,
    stockQuantity,
    backordersAllowed,
    purchasable,
    status: varStatus,
  };
}

/**
 * Converts a raw WooCommerce variation into the frontend ProductVariant shape.
 */
export function transformRawWooVariationToVariant(
  v: WooProductVariation,
  options: {
    parentPrice: number;
    parentSku?: string;
    featuredImage: string;
    colorSwatchMap?: Record<string, string>;
    parentWoo?: Pick<WooProduct, "status" | "manage_stock" | "stock_quantity" | "backorders" | "backorders_allowed">;
  }
): ProductVariant {
  const vRegularPrice = parseFloat(v.regular_price || v.price || String(options.parentPrice || 0));
  const vCurrentPrice = parseFloat(v.price || String(options.parentPrice || 0));
  const availability = evaluateWooVariationAvailability(v, options.parentWoo);

  const attrDict: Record<string, string> = {};
  (v.attributes || []).forEach((a) => {
    if (a.name && a.option) {
      const normName = formatVariationAttributeLabel(a.name);
      attrDict[normName] = a.option;
      attrDict[a.name] = a.option;
      attrDict[a.name.toLowerCase()] = a.option;
    }
  });

  const attrNameString = (v.attributes || []).map((a) => a.option).filter(Boolean).join(" / ") || "Standard Variation";
  const colorAttr = (v.attributes || []).find((a) => isColourAttribute(a.name));
  const storageAttr = (v.attributes || []).find((a) => {
    const lower = a.name.toLowerCase();
    return (
      lower.includes("storage") ||
      lower.includes("capacity") ||
      lower.includes("ram") ||
      lower.includes("memory") ||
      (lower.includes("size") && /^\d+(GB|TB|MB)$/i.test(a.option))
    );
  });

  const parsedColorName =
    colorAttr?.option ||
    (v.attributes?.length === 1 && !storageAttr && v.attributes[0].option ? v.attributes[0].option : "Standard");
  const parsedStorage = storageAttr?.option;

  return {
    id: `var-${v.id}`,
    wooVariationId: v.id,
    sku: v.sku || options.parentSku || `SKU-${v.id}`,
    name: attrNameString,
    colorName: parsedColorName,
    colorHex: getColorHex(parsedColorName, options.colorSwatchMap),
    storage: parsedStorage,
    attributes: attrDict,
    price: Number.isFinite(vCurrentPrice) ? vCurrentPrice : 0,
    originalPrice: Number.isFinite(vRegularPrice) && vRegularPrice > vCurrentPrice ? vRegularPrice : undefined,
    image: normalizeWordPressImageUrl(v.image?.src) || options.featuredImage,
    inStock: availability.available,
    stockStatus: availability.stockStatus,
    status: availability.status,
    purchasable: availability.purchasable,
    onSale: Boolean(v.on_sale),
    manageStock: availability.manageStock,
    stockQuantity: availability.stockQuantity,
    backordersAllowed: availability.backordersAllowed,
  };
}

/**
 * Checks whether a mapped ProductVariant is genuinely purchasable for a requested quantity.
 */
export function isVariantAvailable(variant: ProductVariant | undefined | null, requestedQuantity = 1): boolean {
  if (!variant) return false;
  if (variant.status && variant.status !== "publish") return false;
  if (variant.purchasable === false) return false;
  if (variant.inStock === false) return false;
  if (variant.stockStatus === "outofstock") return false;

  if (variant.manageStock === true && !variant.backordersAllowed && variant.stockStatus !== "onbackorder") {
    if (typeof variant.stockQuantity !== "number" || variant.stockQuantity < requestedQuantity) {
      return false;
    }
  }

  return true;
}

/**
 * Returns true if the product is a variable product with variations.
 */
export function isVariableProduct(product: Product): boolean {
  return Boolean(
    product.type === "variable" ||
      product.hasVariations ||
      (typeof product.variationCount === "number" && product.variationCount > 0) ||
      (product.attributeGroups && product.attributeGroups.length > 0) ||
      (product.variants && product.variants.some((v) => typeof v.wooVariationId === "number"))
  );
}

/**
 * Returns true when actual WooCommerce variations (with numeric wooVariationId) are already populated on the Product.
 */
export function hasRealVariationsLoaded(product: Product): boolean {
  return Boolean(
    product.variants &&
      product.variants.length > 0 &&
      product.variants.every((v) => typeof v.wooVariationId === "number" && v.wooVariationId > 0)
  );
}

/**
 * Returns all genuinely purchasable variants for a Product.
 */
export function getValidAvailableVariants(product: Product, requestedQuantity = 1): ProductVariant[] {
  return (product.variants || []).filter((v) => isVariantAvailable(v, requestedQuantity));
}

/**
 * Evaluates overall Product availability cleanly for cards, listings, wishlist, and compare pages.
 */
export function isProductAvailable(product: Product, requestedQuantity = 1): boolean {
  if (product.status && product.status !== "publish") return false;

  if (isVariableProduct(product)) {
    if (hasRealVariationsLoaded(product)) {
      return getValidAvailableVariants(product, requestedQuantity).length > 0;
    }
    if (typeof product.variationCount === "number" && product.variationCount === 0) {
      return false;
    }
    if (product.variants && product.variants.length > 0) {
      return getValidAvailableVariants(product, requestedQuantity).length > 0;
    }
    return product.inStock !== false && product.stockStatus !== "outofstock";
  }

  if (product.purchasable === false) return false;
  if (product.inStock === false || product.stockStatus === "outofstock") return false;
  if (product.manageStock === true && !product.backordersAllowed && product.stockStatus !== "onbackorder") {
    if (typeof product.stockQuantity !== "number" || product.stockQuantity < requestedQuantity) {
      return false;
    }
  }
  if (product.variants && product.variants.length > 0) {
    return product.variants.some((v) => isVariantAvailable(v, requestedQuantity));
  }
  return true;
}

/**
 * Normalizes an attribute key for reliable matching across pa_*, Color/Colour, Size/Storage, etc.
 */
export function normalizeAttrKeyForMatch(rawKey: string): string {
  return formatVariationAttributeLabel(rawKey).toLowerCase().trim();
}

/**
 * Reads the option value for a given attribute group name from a ProductVariant.
 */
export function findVariantAttributeValue(variant: ProductVariant, groupName: string): string | undefined {
  const normTarget = normalizeAttrKeyForMatch(groupName);
  const targetIsColor = isColourAttribute(groupName);

  if (variant.attributes) {
    for (const [k, v] of Object.entries(variant.attributes)) {
      if (!v) continue;
      if (normalizeAttrKeyForMatch(k) === normTarget || (targetIsColor && isColourAttribute(k))) {
        return v;
      }
    }
  }

  if (targetIsColor && variant.colorName && variant.colorName.toLowerCase() !== "standard") {
    return variant.colorName;
  }

  return undefined;
}

/**
 * Checks if a variant satisfies a target attribute selection map for the given attribute groups.
 * Missing attribute on a real WooCommerce variation counts as an "Any ..." wildcard match ONLY if that key is genuinely absent on the variation.
 */
export function doesVariantMatchAttributes(
  variant: ProductVariant,
  attributeGroups: ProductAttributeGroup[],
  selectedAttributes: Record<string, string>
): boolean {
  if (!attributeGroups || attributeGroups.length === 0) return true;

  for (const group of attributeGroups) {
    const selectedVal = findSelectedValueForGroup(group.name, selectedAttributes);
    if (!selectedVal) {
      return false;
    }
    const vVal = findVariantAttributeValue(variant, group.name);
    if (vVal && vVal.toLowerCase().trim() !== selectedVal.toLowerCase().trim()) {
      return false;
    }
  }

  return true;
}

/**
 * Looks up the selected value for an attribute group in a selectedAttributes map.
 */
export function findSelectedValueForGroup(
  groupName: string,
  selectedAttributes: Record<string, string>
): string | undefined {
  const direct = selectedAttributes[groupName] || selectedAttributes[groupName.toLowerCase()];
  if (direct) return direct;

  const normTarget = normalizeAttrKeyForMatch(groupName);
  const targetIsColor = isColourAttribute(groupName);

  for (const [k, v] of Object.entries(selectedAttributes)) {
    if (!v) continue;
    if (normalizeAttrKeyForMatch(k) === normTarget || (targetIsColor && isColourAttribute(k))) {
      return v;
    }
  }

  return undefined;
}

/**
 * Client-side deduplicated & short-TTL cached fetcher for `/api/products/[id]/variations`.
 * Clears its cache entry on failure so transient network/API errors can be retried cleanly.
 */
export async function fetchProductVariationsCached(productId: string | number): Promise<WooProductVariation[]> {
  const key = String(productId).trim();
  if (!/^\d+$/.test(key)) {
    throw new Error("Invalid product ID");
  }

  const now = Date.now();
  const cached = clientVariationCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const requestPromise = (async () => {
    const res = await fetch(`/api/products/${encodeURIComponent(key)}/variations`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || !data.success || !Array.isArray(data.variations)) {
      throw new Error(data?.message || "Invalid variations payload");
    }
    return data.variations as WooProductVariation[];
  })();

  clientVariationCache.set(key, {
    expiresAt: now + VARIATION_CACHE_TTL_MS,
    promise: requestPromise,
  });

  try {
    return await requestPromise;
  } catch (err) {
    clientVariationCache.delete(key);
    throw err;
  }
}
