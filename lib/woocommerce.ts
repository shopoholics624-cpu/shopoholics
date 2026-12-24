import { Product, CategoryType, LifestyleType, ProductVariant, ProductStructuredInfo, ProductCategoryMeta } from "@/types/product";
import { WooProduct, WooCategory, WooBrand, WooProductQueryParams, WooProductVariation, WooCoupon } from "@/types/woocommerce";
import { HomepageOffer } from "@/types/homepage";
import { isColourAttribute, formatVariationAttributeLabel, formatAttributeValue, getColorHex } from "@/lib/attribute-utils";
import { normalizeWordPressImageUrl } from "@/lib/utils";
import {
  evaluateWooSimpleAvailability,
  isVariantAvailable,
  transformRawWooVariationToVariant,
} from "@/lib/product-availability";

/**
 * Utility to decode common HTML entities returned by WooCommerce API (e.g. &amp; -> &)
 */
export function decodeHtmlEntities(str: string): string {
  if (!str || typeof str !== "string") return "";
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'");
}

/**
 * Strictly validates that an external ID is a positive base-10 integer string (/^\d+$/).
 * Prevents path traversal, query injection, and endpoint manipulation in WooCommerce REST URLs.
 */
export function parseStrictNumericId(id: string | number | null | undefined): string | null {
  if (id === null || id === undefined) return null;
  const raw = String(id).trim();
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return raw;
}

/**
 * Server-side helper to get WooCommerce Environment Variables safely.
 * Returns null if credentials are not configured or are placeholder values.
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
 * Helper to strip HTML tags from raw WooCommerce HTML description strings.
 */
function stripHtml(html: string): string {
  if (!html) return "";
  return html.replace(/<[^>]*>?/gm, "").trim();
}

/**
 * Formats reviewer name safely, stripping any email domain to prevent exposing customer emails.
 */
export function formatReviewerName(rawName?: string): string {
  if (!rawName || typeof rawName !== "string") return "Verified Customer";
  let trimmed = rawName.trim();
  if (!trimmed) return "Verified Customer";

  if (trimmed.includes("@")) {
    trimmed = trimmed.split("@")[0].trim();
  }

  // Extract First Name if full name is provided (e.g. "Shravan Yeole" -> "Shravan")
  if (trimmed.includes(" ")) {
    trimmed = trimmed.split(" ")[0].trim();
  }

  if (!trimmed) return "Verified Customer";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/**
 * Normalizes raw WooCommerce attribute slugs into clean human-readable labels.
 */
export function normalizeAttributeName(rawName: string): string {
  return formatVariationAttributeLabel(rawName);
}

/**
 * Normalizes a WooCommerce product object into the frontend Product interface (types/product.ts).
 */
export function transformWooProductToProduct(
  woo: WooProduct,
  rawVariations?: WooProductVariation[],
  reviewsSummaryMap?: Map<string, { rating: number; reviewCount: number }>,
  colorSwatchMap?: Record<string, string>
): Product {
  const regularPrice = parseFloat(woo.regular_price || woo.price || "0");
  const salePrice = parseFloat(woo.sale_price || "0");
  const currentPrice = parseFloat(woo.price || (salePrice > 0 ? woo.sale_price : woo.regular_price) || "0");

  let discountPercentage = 0;
  if (regularPrice > 0 && salePrice > 0 && salePrice < regularPrice) {
    discountPercentage = Math.round(((regularPrice - salePrice) / regularPrice) * 100);
  }

  // Find Brand attribute if available
  const brandAttr = woo.attributes?.find(
    (attr) => attr.name.toLowerCase() === "brand" || attr.name.toLowerCase() === "manufacturer"
  );
  const categoryName = woo.categories?.[0]?.name || "Electronics";
  const rawBrandName = brandAttr?.options?.[0];
  const brandName = (rawBrandName && rawBrandName.toLowerCase() !== categoryName.toLowerCase())
    ? rawBrandName
    : categoryName;

  // Map Category slug to frontend CategoryType
  const primaryCategorySlug = (woo.categories?.[0]?.slug || "smartphones").toLowerCase();
  const validCategories: CategoryType[] = [
    "smartphones",
    "laptops",
    "desktops",
    "wearables",
    "audio",
    "gaming",
    "cameras",
    "smarthome",
    "monitors",
    "storage",
    "office",
    "accessories",
  ];
  const mappedCategory: CategoryType = validCategories.includes(primaryCategorySlug as CategoryType)
    ? (primaryCategorySlug as CategoryType)
    : "smartphones";

  // Images
  const fallbackImage = "https://images.unsplash.com/photo-1592899677977-9c10ca588bbd?q=80&w=1200&auto=format&fit=crop";
  const images = woo.images?.length > 0
    ? woo.images.map((img) => normalizeWordPressImageUrl(img.src)).filter(Boolean)
    : [fallbackImage];
  const featuredImage = images[0] || fallbackImage;

  // Extract raw WooCommerce description and short_description independently
  const wooDescription = (woo.description || "").trim();
  const wooShortDescription = (woo.short_description || "").trim();

  // Dictionary of all attributes for structured spec mapping
  const specMap: Record<string, string> = {};
  (woo.attributes || []).forEach((attr) => {
    const label = normalizeAttributeName(attr.name);
    const val = attr.options.join(", ");
    specMap[label] = val;
    specMap[attr.name] = val;
    specMap[attr.name.toLowerCase()] = val;
  });

  // WooCommerce Product Attributes Classification (Strict WooCommerce "variation" Flag Logic)
  // Used for variations = ON (attr.variation === true)  -> Variation Selection beside product images
  // Used for variations = OFF (attr.variation === false) -> Technical Specifications section below

  // 1. Variation Attributes (Used for variations = ON)
  const variationAttributes = (woo.attributes || []).filter(
    (attr) => attr.options && attr.options.length > 0 && Boolean(attr.variation) === true
  );

  const colorSwatches: Record<string, string> = {};
  const attributeGroups = variationAttributes.map((attr) => {
    if (isColourAttribute(attr.name)) {
      const optionColors: Record<string, string> = {};
      attr.options.forEach((opt) => {
        const hex = getColorHex(opt, colorSwatchMap);
        optionColors[opt] = hex;
        optionColors[opt.toLowerCase()] = hex;
        colorSwatches[opt] = hex;
        colorSwatches[opt.toLowerCase()] = hex;
      });
      return {
        name: normalizeAttributeName(attr.name),
        options: attr.options,
        optionColors,
      };
    }
    return {
      name: normalizeAttributeName(attr.name),
      options: attr.options,
    };
  });

  // Track variation attribute names to prevent duplicates in Technical Specifications
  const variationAttrNames = new Set<string>();
  variationAttributes.forEach((attr) => {
    variationAttrNames.add(normalizeAttributeName(attr.name).toLowerCase().trim());
    variationAttrNames.add(attr.name.toLowerCase().trim());
  });

  // 2. Non-Variation Attributes (Used for variations = OFF) -> Technical Specifications below
  const specNameSet = new Set<string>();
  const specs: Array<{ name: string; value: string; category: "Performance" }> = [];

  (woo.attributes || []).forEach((attr) => {
    if (!attr.options || attr.options.length === 0) return;
    const normName = normalizeAttributeName(attr.name);
    const lowerNorm = normName.toLowerCase().trim();
    const lowerRaw = attr.name.toLowerCase().trim();

    // Skip variation attributes (they are shown beside product images, not repeated below)
    if (Boolean(attr.variation) === true || variationAttrNames.has(lowerNorm) || variationAttrNames.has(lowerRaw)) {
      return;
    }

    // Skip duplicates within specs
    if (specNameSet.has(lowerNorm)) return;
    specNameSet.add(lowerNorm);

    specs.push({
      name: normName,
      value: attr.options.join(", "),
      category: "Performance",
    });
  });

  // Build variants from raw WooCommerce variations if provided
  const isVariableParent =
    woo.type === "variable" ||
    (Array.isArray(rawVariations) && rawVariations.length > 0) ||
    (Array.isArray(woo.variations) && woo.variations.length > 0);
  const simpleAvailability = evaluateWooSimpleAvailability(woo);

  let variants: ProductVariant[] = [];

  if (Array.isArray(rawVariations)) {
    variants = rawVariations.map((v) =>
      transformRawWooVariationToVariant(v, {
        parentPrice: currentPrice,
        parentSku: woo.sku,
        featuredImage,
        colorSwatchMap,
        parentWoo: woo,
      })
    );
  } else if (woo.attributes && woo.attributes.length > 0) {
    // Generate catalog summary variants from attributes (no wooVariationId yet)
    const firstAttr = woo.attributes[0];
    const normFirstName = normalizeAttributeName(firstAttr.name);
    const catalogAvailable = isVariableParent
      ? woo.status === "publish" && (!Array.isArray(woo.variations) || woo.variations.length > 0)
      : simpleAvailability.available;
    const catalogStockStatus = isVariableParent
      ? catalogAvailable
        ? "instock"
        : "outofstock"
      : simpleAvailability.stockStatus;

    variants = firstAttr.options.map((opt, idx) => ({
      id: `var-${woo.id}-${idx}`,
      sku: woo.sku || `SKU-${woo.id}-${idx}`,
      name: opt,
      colorName: normFirstName === "Colour" ? opt : "Standard",
      colorHex:
        normFirstName === "Colour"
          ? getColorHex(opt, colorSwatchMap)
          : idx % 2 === 0
          ? "#8B0000"
          : "#261816",
      storage: normFirstName === "Storage" ? opt : undefined,
      attributes: { [firstAttr.name]: opt, [firstAttr.name.toLowerCase()]: opt, [normFirstName]: opt },
      price: currentPrice,
      originalPrice: regularPrice > currentPrice ? regularPrice : undefined,
      image: featuredImage,
      inStock: catalogAvailable,
      stockStatus: catalogStockStatus,
      status: woo.status || "publish",
      purchasable: isVariableParent ? catalogAvailable : simpleAvailability.purchasable,
      manageStock: isVariableParent ? false : simpleAvailability.manageStock,
      stockQuantity: isVariableParent ? null : simpleAvailability.stockQuantity,
      backordersAllowed: isVariableParent ? false : simpleAvailability.backordersAllowed,
    }));
  } else if (!isVariableParent) {
    // Single default variant for simple products
    variants = [
      {
        id: `var-${woo.id}-default`,
        sku: woo.sku || `SKU-${woo.id}`,
        name: "Standard Edition",
        colorName: "Standard",
        colorHex: "#8B0000",
        price: currentPrice,
        originalPrice: regularPrice > currentPrice ? regularPrice : undefined,
        image: featuredImage,
        inStock: simpleAvailability.available,
        stockStatus: simpleAvailability.stockStatus,
        status: simpleAvailability.status,
        purchasable: simpleAvailability.purchasable,
        manageStock: simpleAvailability.manageStock,
        stockQuantity: simpleAvailability.stockQuantity,
        backordersAllowed: simpleAvailability.backordersAllowed,
      },
    ];
  }

  // Weight & Dimensions into structuredInfo
  const parsedWeight = parseFloat(woo.weight || "0");
  const parsedLength = parseFloat(woo.dimensions?.length || "0");
  const parsedWidth = parseFloat(woo.dimensions?.width || "0");
  const parsedHeight = parseFloat(woo.dimensions?.height || "0");

  const structuredInfo: ProductStructuredInfo = {
    overview: wooDescription,
    keyFeatures: [],
    weight: parsedWeight > 0 ? { value: parsedWeight, unit: "kg" } : undefined,
    dimensions:
      parsedLength > 0 || parsedWidth > 0 || parsedHeight > 0
        ? { length: parsedLength, width: parsedWidth, height: parsedHeight, unit: "cm" }
        : undefined,
    specs: {
      displaySize: specMap["Display Size"] || specMap["Display"] || specMap["Screen Size"] || specMap["pa_display"],
      displayResolution: specMap["Resolution"] || specMap["Display Resolution"] || specMap["pa_resolution"],
      refreshRate: specMap["Refresh Rate"] || specMap["pa_refresh_rate"],
      processor: specMap["Processor"] || specMap["Chipset"] || specMap["CPU"] || specMap["pa_processor"],
      memory: specMap["RAM"] || specMap["Memory"] || specMap["pa_ram"],
      storage: specMap["Storage"] || specMap["Capacity"] || specMap["pa_storage"],
      cameraMain: specMap["Main Camera"] || specMap["Camera"] || specMap["Rear Camera"] || specMap["pa_camera"],
      cameraFront: specMap["Front Camera"] || specMap["pa_front_camera"],
      batteryCapacity: specMap["Battery"] || specMap["Battery Capacity"] || specMap["pa_battery"],
      chargingSpeed: specMap["Charging Speed"] || specMap["Fast Charging"] || specMap["pa_charging"],
      os: specMap["Operating System"] || specMap["OS"] || specMap["pa_os"],
      graphics: specMap["Graphics"] || specMap["GPU"] || specMap["pa_graphics"],
      soundProfile: specMap["Sound Profile"] || specMap["Audio"] || specMap["pa_audio"],
      noiseCancellation: specMap["Noise Cancellation"] || specMap["ANC"] || specMap["pa_anc"],
      ...specMap,
    },
  };

  // Build category metadata list with HTML entity decoding
  const categoriesList: ProductCategoryMeta[] = (woo.categories || []).map((c) => ({
    id: c.id,
    name: decodeHtmlEntities(c.name),
    slug: c.slug,
    parent: c.parent,
  }));

  // Primary Category Selection Algorithm:
  // 1. Filter out administrative categories ("uncategorized", "featured").
  // 2. Prefer specific child category (parent > 0, or last non-administrative entry in list).
  // 3. Fallback to first valid entry or default Catalog object.
  const validCatList = categoriesList.filter(
    (c) => c.slug !== "uncategorized" && c.slug !== "featured"
  );
  const primaryCategory =
    validCatList.find((c) => typeof c.parent === "number" && c.parent > 0) ||
    validCatList[validCatList.length - 1] ||
    validCatList[0] || {
      id: 0,
      name: "Catalog",
      slug: "all",
    };

  const pidStr = String(woo.id);
  let ratingNum = 0;
  let countNum = 0;

  if (reviewsSummaryMap && reviewsSummaryMap.has(pidStr)) {
    const summary = reviewsSummaryMap.get(pidStr)!;
    ratingNum = summary.rating;
    countNum = summary.reviewCount;
  } else {
    const rawRating = parseFloat(woo.average_rating || "0");
    ratingNum = isNaN(rawRating) ? 0 : rawRating;
    const rawCount = typeof woo.rating_count === "number" ? woo.rating_count : parseInt(String(woo.rating_count || "0"), 10) || 0;
    countNum = ratingNum > 0 && rawCount === 0 ? 1 : rawCount;
  }

  // Derive accurate product-level availability:
  // For variable products with loaded variations, evaluate actual variations instead of relying on parent stock_status.
  let productInStock: boolean;
  let productStockStatus: "instock" | "outofstock" | "onbackorder";

  if (isVariableParent) {
    if (Array.isArray(rawVariations)) {
      const hasInstock = variants.some((v) => isVariantAvailable(v) && v.stockStatus !== "onbackorder");
      const hasBackorder = variants.some((v) => isVariantAvailable(v) && v.stockStatus === "onbackorder");
      productInStock = hasInstock || hasBackorder;
      productStockStatus = hasInstock ? "instock" : hasBackorder ? "onbackorder" : "outofstock";
    } else {
      const hasVariationsDeclared = !Array.isArray(woo.variations) || woo.variations.length > 0;
      productInStock = woo.status === "publish" && hasVariationsDeclared;
      productStockStatus = productInStock ? "instock" : "outofstock";
    }
  } else {
    productInStock = simpleAvailability.available;
    productStockStatus = simpleAvailability.stockStatus;
  }

  return {
    id: String(woo.id),
    slug: woo.slug || `product-${woo.id}`,
    title: woo.name,
    type: woo.type || (isVariableParent ? "variable" : "simple"),
    hasVariations: isVariableParent,
    tagline: stripHtml(woo.short_description) || woo.name,
    brand: brandName,
    category: mappedCategory,
    categorySlugs: (woo.categories || []).map((c) => c.slug),
    categoryIds: (woo.categories || []).map((c) => c.id),
    categories: categoriesList,
    primaryCategory,
    categoryLabel: primaryCategory.name || decodeHtmlEntities(woo.categories?.[0]?.name) || "Electronics",
    lifestyle: ["work", "travel"] as LifestyleType[],
    price: currentPrice,
    originalPrice: regularPrice > currentPrice ? regularPrice : undefined,
    rating: ratingNum,
    reviewCount: countNum,
    badge: woo.featured ? "FLAGSHIP" : woo.total_sales > 10 ? "BEST SELLER" : undefined,
    isFeatured: woo.featured || false,
    isTrending: woo.total_sales > 5,
    isNewArrival: true,
    discountPercentage: discountPercentage > 0 ? discountPercentage : undefined,
    emiAvailable: true,
    freeDelivery: true,
    expressDelivery: true,
    featuredImage,
    images,
    description: wooDescription,
    shortDescription: wooShortDescription,
    short_description: wooShortDescription,
    features: [],
    variants,
    attributeGroups: attributeGroups.length > 0 ? attributeGroups : undefined,
    ...(Object.keys(colorSwatches).length > 0 ? { colorSwatches } : {}),
    specs,
    structuredInfo,
    sku: woo.sku || undefined,
    inStock: productInStock,
    stockStatus: productStockStatus,
    status: woo.status || "publish",
    purchasable: isVariableParent ? productInStock : simpleAvailability.purchasable,
    onSale: Boolean(woo.on_sale),
    brandIds: Array.isArray(woo.brands) ? woo.brands.map((b) => b.id) : undefined,
    manageStock: isVariableParent ? false : simpleAvailability.manageStock,
    stockQuantity: isVariableParent ? null : simpleAvailability.stockQuantity,
    backordersAllowed: isVariableParent ? false : simpleAvailability.backordersAllowed,
    variationCount: Array.isArray(woo.variations) ? woo.variations.length : rawVariations?.length,
  };
}

/**
 * Fetches products from WooCommerce REST API v3 (Server-side only).
 */
export async function getWooProducts(params?: WooProductQueryParams): Promise<{
  products: Product[];
  total: number;
  totalPages: number;
  isMockData: boolean;
}> {
  const creds = getWooCommerceCredentials();

  if (!creds) {
    return {
      products: [],
      total: 0,
      totalPages: 0,
      isMockData: true,
    };
  }

  const query = new URLSearchParams();
  if (params?.page) query.append("page", String(params.page));
  // When searching, fetch up to 100 real products from store to allow multi-faceted scoring
  if (params?.search && params.search.trim()) {
    query.append("per_page", "100");
  } else if (params?.per_page) {
    query.append("per_page", String(params.per_page));
  }

  if (params?.category && params.category !== "all") {
    const catStr = params.category.trim();
    if (/^\d+$/.test(catStr)) {
      query.append("category", catStr);
    } else {
      const allCategories = await getWooCategories();
      const targetSlug = catStr.toLowerCase();

      const aliasMap: Record<string, string[]> = {
        smartphones: ["smart-phones", "mobile-phones", "smartphones"],
        laptops: ["laptops", "notebooks", "desktops-laptops"],
        audio: ["headphones-earphones", "home-theatres", "studio-audio", "speakers"],
        wearables: ["smart-watches", "wearables"],
        cameras: ["cctv-cameras", "cameras-drones", "content-creation"],
        smarthome: ["security-solutions", "smart-home-automation"],
        storage: ["storage-devices", "hard-disks", "pendrives"],
        office: ["printers", "computer-accessories", "apps-softwares"],
      };

      const possibleSlugs = aliasMap[targetSlug] || [targetSlug];

      const foundCat = allCategories.find(
        (c) =>
          possibleSlugs.includes(c.slug.toLowerCase()) ||
          c.slug.toLowerCase() === targetSlug ||
          c.name.toLowerCase() === targetSlug ||
          String(c.id) === targetSlug
      );

      if (foundCat) {
        query.append("category", String(foundCat.id));
      }
    }
  }

  if (params?.brand && params.brand !== "all") {
    const brandStr = params.brand.trim();
    if (/^\d+$/.test(brandStr)) {
      query.append("brand", brandStr);
    } else {
      const allBrands = await getWooBrands();
      const targetBrandSlug = brandStr.toLowerCase();

      const foundBrand = allBrands.find(
        (b) =>
          b.slug.toLowerCase() === targetBrandSlug ||
          b.name.toLowerCase() === targetBrandSlug ||
          String(b.id) === targetBrandSlug
      );

      if (foundBrand) {
        query.append("brand", String(foundBrand.id));
      }
    }
  }

  if (params?.orderby) query.append("orderby", params.orderby);
  if (params?.order) query.append("order", params.order);
  if (params?.slug) query.append("slug", params.slug);
  if (params?.status) query.append("status", params.status);
  else query.append("status", "publish");

  const endpoint = `${creds.baseUrl}/wp-json/wc/v3/products?${query.toString()}`;

  try {
    const res = await fetch(endpoint, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 60 },
    });

    if (!res.ok) {
      console.error(`[WooCommerce Service] API error HTTP ${res.status}`);
      return { products: [], total: 0, totalPages: 0, isMockData: true };
    }

    const rawWooProducts: WooProduct[] = await res.json();

    // Apply intelligent multi-faceted relevance scoring when search query is present
    let finalRawProducts = rawWooProducts;
    if (params?.search && params.search.trim()) {
      finalRawProducts = scoreAndRankWooProducts(rawWooProducts, params.search);
    }

    const [reviewsMap, colorSwatchMap] = await Promise.all([
      getWooApprovedReviewsSummaryMap(),
      getWooGlobalColorSwatchMap(),
    ]);

    // If a variable product's parent says outofstock or unpurchasable in WooCommerce,
    // fetch its actual variations so we never falsely mark it unavailable when variations exist in stock.
    const parentOutOfStockVariables = finalRawProducts.filter(
      (p) =>
        p.status === "publish" &&
        p.type === "variable" &&
        Array.isArray(p.variations) &&
        p.variations.length > 0 &&
        (p.stock_status === "outofstock" || p.purchasable === false)
    );

    const fetchedVariationsByProductId = new Map<number, WooProductVariation[]>();
    if (parentOutOfStockVariables.length > 0) {
      await Promise.all(
        parentOutOfStockVariables.map(async (p) => {
          const vars = await getWooProductVariations(p.id);
          fetchedVariationsByProductId.set(p.id, vars);
        })
      );
    }

    const normalizedProducts = finalRawProducts.map((p) =>
      transformWooProductToProduct(
        p,
        fetchedVariationsByProductId.get(p.id),
        reviewsMap,
        colorSwatchMap
      )
    );

    return {
      products: normalizedProducts,
      total: normalizedProducts.length,
      totalPages: 1,
      isMockData: false,
    };
  } catch (error) {
    console.error("[WooCommerce Service] Request failed:", error instanceof Error ? error.message : error);
    return { products: [], total: 0, totalPages: 0, isMockData: true };
  }
}

/**
 * Intelligent Multi-Faceted Relevance Scoring for WooCommerce Products
 * Matches across:
 * - Product Title (Exact match, Prefix match, Word boundaries, Substring)
 * - Categories (Name & Slug match, e.g. "head" -> "Headphones & Earphones", "lap" -> "Laptops", "watch" -> "Smart Watches", "phone" -> "Smartphones / Mobile Phones")
 * - Product Tags (e.g. "headphone", "earbuds", "cellphone", "photoshop", "magsafe")
 * - Brand & Attributes (e.g. "Apple", "Samsung", "Phonokart", "Wireless", "ANC", "10000mAh")
 * - Short description and Specifications
 *
 * Ranks closest matches first, followed by broader related matches.
 */
export function scoreAndRankWooProducts(
  products: WooProduct[],
  searchQuery: string
): WooProduct[] {
  const cleanQuery = searchQuery.trim().toLowerCase();
  if (!cleanQuery) return products;

  const tokens = cleanQuery.split(/\s+/).filter(Boolean);

  const scored = products.map((p) => {
    const title = decodeHtmlEntities(p.name || "").toLowerCase();
    const desc = decodeHtmlEntities(
      (p.description || "") + " " + (p.short_description || "")
    ).toLowerCase();
    const categories = (p.categories || []).map((c) =>
      (decodeHtmlEntities(c.name || "") + " " + (c.slug || "")).toLowerCase()
    );
    const tags = (p.tags || []).map((t) =>
      decodeHtmlEntities(t.name || "").toLowerCase()
    );
    const attributes = (p.attributes || []).map((a) =>
      [
        decodeHtmlEntities(a.name || "").toLowerCase(),
        ...(a.options || []).map((o) => decodeHtmlEntities(o).toLowerCase()),
      ].join(" ")
    );

    let totalScore = 0;
    let matchedTokens = 0;

    for (const token of tokens) {
      let tokenScore = 0;

      // 1. Exact title match or title starts with token (Highest relevance)
      if (title === token) {
        tokenScore += 160;
      } else if (title.startsWith(token)) {
        tokenScore += 120;
      } else if (title.includes(token)) {
        const words = title.split(/[\s\-_\/]+/);
        if (words.some((w) => w === token || w.startsWith(token))) {
          tokenScore += 90;
        } else {
          tokenScore += 70;
        }
      }

      // 2. Category matching (e.g. "head" matches "Headphones & Earphones", "lap" matches "Laptops", "watch" matches "Smart Watches")
      for (const cat of categories) {
        if (cat.includes(token)) {
          tokenScore += 55;
          break;
        }
      }

      // 3. Tag matching (e.g. "head" matches "headphone", "ear" matches "earbuds")
      for (const tag of tags) {
        if (tag.includes(token)) {
          tokenScore += 45;
          break;
        }
      }

      // 4. Attribute / Brand matching (e.g. "wireless", "magsafe", "10000mah")
      for (const attr of attributes) {
        if (attr.includes(token)) {
          tokenScore += 35;
          break;
        }
      }

      // 5. Description matching
      if (desc.includes(token)) {
        tokenScore += 20;
      }

      if (tokenScore > 0) {
        matchedTokens++;
        totalScore += tokenScore;
      }
    }

    if (tokens.length > 1 && matchedTokens < tokens.length) {
      totalScore = Math.floor(totalScore * (matchedTokens / tokens.length) * 0.5);
    }

    return { product: p, score: totalScore };
  });

  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.product);
}

/**
 * Fetches WooCommerce product variations for a variable product (Server-side only).
 */
export async function getWooProductVariations(productId: string | number): Promise<WooProductVariation[]> {
  const creds = getWooCommerceCredentials();
  const safeProductId = parseStrictNumericId(productId);
  if (!creds || !safeProductId) return [];

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/${safeProductId}/variations?per_page=100`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 60 },
    });

    if (!res.ok) return [];
    const rawVariations: WooProductVariation[] = await res.json();
    return (rawVariations || []).map((v) => ({
      ...v,
      image: v.image
        ? { ...v.image, src: normalizeWordPressImageUrl(v.image.src) }
        : v.image,
    }));
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch product variations:", error instanceof Error ? error.message : error);
    return [];
  }
}

/**
 * Fetches a single WooCommerce product variation by product ID and variation ID (Server-side only).
 */
export async function getWooVariationById(
  productId: string | number,
  variationId: string | number
): Promise<WooProductVariation | null> {
  const creds = getWooCommerceCredentials();
  const safeProductId = parseStrictNumericId(productId);
  const safeVariationId = parseStrictNumericId(variationId);
  if (!creds || !safeProductId || !safeVariationId) return null;

  try {
    const res = await fetch(
      `${creds.baseUrl}/wp-json/wc/v3/products/${safeProductId}/variations/${safeVariationId}`,
      {
        method: "GET",
        headers: {
          Authorization: creds.authHeader,
          "Content-Type": "application/json",
        },
        next: { revalidate: 60 },
      }
    );

    if (!res.ok) return null;
    const rawVariation: WooProductVariation = await res.json();
    if (!rawVariation) return null;

    return {
      ...rawVariation,
      image: rawVariation.image
        ? { ...rawVariation.image, src: normalizeWordPressImageUrl(rawVariation.image.src) }
        : rawVariation.image,
    };
  } catch (error) {
    console.error(
      `[WooCommerce Service] Failed to fetch variation ${variationId} for product ${productId}:`,
      error instanceof Error ? error.message : error
    );
    return null;
  }
}

/**
 * Fetches a single WooCommerce product by slug (Server-side only).
 */
export async function getWooProductBySlug(slug: string): Promise<Product | null> {
  const creds = getWooCommerceCredentials();
  if (!creds) return null;

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products?slug=${encodeURIComponent(slug)}`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 60 },
    });

    if (!res.ok) return null;

    const rawWooList: WooProduct[] = await res.json();
    if (!rawWooList || rawWooList.length === 0) return null;

    const rawWooProduct = rawWooList[0];
    if (rawWooProduct.status && rawWooProduct.status !== "publish") return null;
    const isVarProd =
      rawWooProduct.type === "variable" ||
      (Array.isArray(rawWooProduct.variations) && rawWooProduct.variations.length > 0);

    const [reviewsMap, colorSwatchMap, rawVariations] = await Promise.all([
      getWooApprovedReviewsSummaryMap(),
      getWooGlobalColorSwatchMap(),
      isVarProd ? getWooProductVariations(rawWooProduct.id) : Promise.resolve(undefined),
    ]);

    return transformWooProductToProduct(rawWooProduct, rawVariations, reviewsMap, colorSwatchMap);
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch product by slug:", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Fetches a single WooCommerce product by ID (Server-side only).
 */
export async function getWooProductById(id: string | number): Promise<Product | null> {
  const creds = getWooCommerceCredentials();
  const safeId = parseStrictNumericId(id);
  if (!creds || !safeId) return null;

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/${safeId}`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 60 },
    });

    if (!res.ok) return null;

    const rawWooProduct: WooProduct = await res.json();
    if (!rawWooProduct || (rawWooProduct.status && rawWooProduct.status !== "publish")) return null;
    const isVarProd =
      rawWooProduct.type === "variable" ||
      (Array.isArray(rawWooProduct.variations) && rawWooProduct.variations.length > 0);

    const [reviewsMap, colorSwatchMap, rawVariations] = await Promise.all([
      getWooApprovedReviewsSummaryMap(),
      getWooGlobalColorSwatchMap(),
      isVarProd ? getWooProductVariations(rawWooProduct.id) : Promise.resolve(undefined),
    ]);

    return transformWooProductToProduct(rawWooProduct, rawVariations, reviewsMap, colorSwatchMap);
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch product by ID:", error instanceof Error ? error.message : error);
    return null;
  }
}

let cachedGlobalColorSwatches: { data: Record<string, string>; expiresAt: number } | null = null;

function extractWooSwatchHex(term: any): string | null {
  if (!term || typeof term !== "object") return null;

  const wvsPrimary = term.woo_variation_swatches?.primary_color;
  if (typeof wvsPrimary === "string" && /^#[0-9a-f]{3,8}$/i.test(wvsPrimary.trim())) {
    return wvsPrimary.trim();
  }

  const ethemeVal = term.etheme_options?.["st-color-swatch"];
  if (typeof ethemeVal === "string" && ethemeVal.trim()) {
    const match = ethemeVal.match(/#[0-9a-f]{6}|#[0-9a-f]{3}/i);
    if (match) return match[0];
  } else if (Array.isArray(ethemeVal) && typeof ethemeVal[0] === "string") {
    const match = ethemeVal[0].match(/#[0-9a-f]{6}|#[0-9a-f]{3}/i);
    if (match) return match[0];
  }

  return null;
}

/**
 * Fetches global WooCommerce color attribute terms and their configured swatch hex codes (Server-side cached).
 */
export async function getWooGlobalColorSwatchMap(forceFresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceFresh && cachedGlobalColorSwatches && cachedGlobalColorSwatches.expiresAt > now) {
    return cachedGlobalColorSwatches.data;
  }

  const map: Record<string, string> = {};
  const creds = getWooCommerceCredentials();
  if (!creds) return cachedGlobalColorSwatches?.data || map;

  try {
    const attrsRes = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/attributes`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(8000),
    });

    if (!attrsRes.ok) return cachedGlobalColorSwatches?.data || map;
    const attrs: any[] = await attrsRes.json();
    if (!Array.isArray(attrs)) return cachedGlobalColorSwatches?.data || map;

    const colorAttrs = attrs.filter(
      (a) =>
        a &&
        a.id &&
        ((typeof a.type === "string" &&
          (a.type.toLowerCase().includes("color") || a.type.toLowerCase().includes("swatch"))) ||
          isColourAttribute(a.name || ""))
    );

    await Promise.all(
      colorAttrs.map(async (attr) => {
        try {
          const termsRes = await fetch(
            `${creds.baseUrl}/wp-json/wc/v3/products/attributes/${attr.id}/terms?per_page=100`,
            {
              method: "GET",
              headers: {
                Authorization: creds.authHeader,
                "Content-Type": "application/json",
              },
              next: { revalidate: 300 },
              signal: AbortSignal.timeout(8000),
            }
          );
          if (!termsRes.ok) return;
          const terms: any[] = await termsRes.json();
          if (!Array.isArray(terms)) return;

          for (const term of terms) {
            const hex = extractWooSwatchHex(term);
            if (!hex) continue;
            if (typeof term.name === "string" && term.name.trim()) {
              map[term.name.trim().toLowerCase()] = hex;
            }
            if (typeof term.slug === "string" && term.slug.trim()) {
              map[term.slug.trim().toLowerCase()] = hex;
            }
          }
        } catch {
          // Ignore individual attribute fetch failure
        }
      })
    );

    cachedGlobalColorSwatches = {
      data: map,
      expiresAt: now + 5 * 60 * 1000,
    };

    return map;
  } catch (err) {
    console.warn("[WooCommerce Service] Failed to fetch global color swatches:", err);
    return cachedGlobalColorSwatches?.data || map;
  }
}

let cachedCategories: { data: WooCategory[]; expiresAt: number } | null = null;

/**
 * Fetches WooCommerce product categories with in-memory TTL caching (Server-side only).
 */
export async function getWooCategories(forceFresh = false): Promise<WooCategory[]> {
  const now = Date.now();
  if (!forceFresh && cachedCategories && cachedCategories.expiresAt > now) {
    return cachedCategories.data;
  }

  const creds = getWooCommerceCredentials();
  if (!creds) return cachedCategories?.data || [];

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/categories?per_page=100`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 300 },
    });

    if (!res.ok) return cachedCategories?.data || [];
    const rawCategories: WooCategory[] = await res.json();
    const mapped = rawCategories.map((c) => ({
      ...c,
      name: decodeHtmlEntities(c.name),
      image: c.image ? { ...c.image, src: normalizeWordPressImageUrl(c.image.src) } : undefined,
    }));

    cachedCategories = {
      data: mapped,
      expiresAt: now + 5 * 60 * 1000, // 5 minutes TTL
    };

    return mapped;
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch categories:", error instanceof Error ? error.message : error);
    return cachedCategories?.data || [];
  }
}

/**
 * Centralized Category Visibility Helper:
 * A category is visible if:
 * 1. category.count > 0
 * OR
 * 2. It is a parent category (count = 0) with at least one active child category (child.count > 0).
 */
export function isCategoryVisible(category: WooCategory, allCategories: WooCategory[] = []): boolean {
  if (!category) return false;

  // Direct product count > 0
  if (category.count && category.count > 0) {
    return true;
  }

  // Check if any child category has products > 0
  const hasActiveChild = allCategories.some(
    (child) => child.parent === category.id && isCategoryVisible(child, allCategories)
  );

  return hasActiveChild;
}

/**
 * Fetches ONLY visible WooCommerce product categories (Server-side only).
 * Filters out empty categories where count = 0 and no active child categories exist.
 */
export async function getWooVisibleCategories(): Promise<WooCategory[]> {
  const allCategories = await getWooCategories();
  if (!allCategories || allCategories.length === 0) return [];

  return allCategories.filter((cat) => isCategoryVisible(cat, allCategories));
}

/**
 * Resolves a single WooCommerce category by slug or ID.
 */
export async function getWooCategoryBySlug(slugOrId: string): Promise<WooCategory | null> {
  const categories = await getWooCategories();
  if (!categories || categories.length === 0) return null;

  const target = slugOrId.toLowerCase().trim();
  return (
    categories.find(
      (c) => c.slug.toLowerCase() === target || String(c.id) === target || c.name.toLowerCase() === target
    ) || null
  );
}

let cachedBrands: { data: WooBrand[]; expiresAt: number } | null = null;

/**
 * Fetches WooCommerce product brands with in-memory TTL caching (Server-side only).
 */
export async function getWooBrands(forceFresh = false): Promise<WooBrand[]> {
  const now = Date.now();
  if (!forceFresh && cachedBrands && cachedBrands.expiresAt > now) {
    return cachedBrands.data;
  }

  const creds = getWooCommerceCredentials();
  if (!creds) return cachedBrands?.data || [];

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/brands?per_page=100`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 300 },
    });

    if (!res.ok) return cachedBrands?.data || [];
    const rawBrands: WooBrand[] = await res.json();
    const mapped = rawBrands.map((b) => ({
      ...b,
      name: decodeHtmlEntities(b.name),
      image: b.image ? { ...b.image, src: normalizeWordPressImageUrl(b.image.src) } : undefined,
    }));

    cachedBrands = {
      data: mapped,
      expiresAt: now + 5 * 60 * 1000, // 5 minutes TTL
    };

    return mapped;
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch brands:", error instanceof Error ? error.message : error);
    return cachedBrands?.data || [];
  }
}

/**
 * Resolves a single WooCommerce brand by slug or ID.
 */
export async function getWooBrandBySlug(slugOrId: string): Promise<WooBrand | null> {
  const brands = await getWooBrands();
  if (!brands || brands.length === 0) return null;

  const target = slugOrId.toLowerCase().trim();
  return (
    brands.find(
      (b) => b.slug.toLowerCase() === target || String(b.id) === target || b.name.toLowerCase() === target
    ) || null
  );
}

/**
 * Fetches WooCommerce customer data by customerId server-side.
 */
export async function getWooCustomerById(customerId: number): Promise<any | null> {
  const creds = getWooCommerceCredentials();
  const safeCustomerId = parseStrictNumericId(customerId);
  if (!creds || !safeCustomerId) return null;

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/customers/${safeCustomerId}`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    });

    if (!res.ok) return null;
    return await res.json();
  } catch (error) {
    console.error("[WooCommerce Service] Failed to fetch customer:", error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Permanently deletes a customer account from WooCommerce via REST API.
 */
export async function deleteWooCustomer(customerId: number): Promise<{ success: boolean; message?: string }> {
  const creds = getWooCommerceCredentials();
  const safeCustomerId = parseStrictNumericId(customerId);
  if (!creds || !safeCustomerId) {
    return { success: false, message: "WooCommerce credentials or valid customer ID missing." };
  }

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/customers/${safeCustomerId}?force=true`, {
      method: "DELETE",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      cache: "no-store",
    });

    if (res.ok) {
      return { success: true, message: "WooCommerce customer deleted successfully." };
    }

    const errData = await res.json().catch(() => ({}));
    return {
      success: false,
      message: errData.message || `WooCommerce returned status ${res.status}`,
    };
  } catch (error) {
    console.error("[WooCommerce Service] Failed to delete customer:", error instanceof Error ? error.message : error);
    return { success: false, message: "Unable to connect to WooCommerce service." };
  }
}

/**
 * Updates a customer's password in WooCommerce via REST API.
 */
export async function updateWooCustomerPassword(
  customerId: number,
  newPassword: string
): Promise<{ success: boolean; message?: string }> {
  const creds = getWooCommerceCredentials();
  const safeCustomerId = parseStrictNumericId(customerId);
  if (!creds || !safeCustomerId || !newPassword) {
    return { success: false, message: "WooCommerce credentials, valid customer ID, or password missing." };
  }

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/customers/${safeCustomerId}`, {
      method: "PUT",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: newPassword }),
      cache: "no-store",
    });

    if (res.ok) {
      return { success: true, message: "Password updated successfully in WooCommerce." };
    }

    const errData = await res.json().catch(() => ({}));
    return {
      success: false,
      message: errData.message || "Failed to update password in WooCommerce.",
    };
  } catch (error) {
    console.error("[WooCommerce Service] Failed to update customer password:", error instanceof Error ? error.message : error);
    return { success: false, message: "Unable to connect to WooCommerce service." };
  }
}

export interface WooReview {
  id: number;
  date_created: string;
  reviewer: string;
  reviewer_email?: string;
  review: string;
  rating: number;
  verified: boolean;
}

let cachedCustomerMap: { data: Map<string, string>; expiresAt: number } | null = null;

/**
 * Fetches WooCommerce customers and builds a map of email/username -> first_name
 */
export async function getWooCustomerFirstNameMap(forceFresh = false): Promise<Map<string, string>> {
  const now = Date.now();
  if (!forceFresh && cachedCustomerMap && cachedCustomerMap.expiresAt > now) {
    return cachedCustomerMap.data;
  }

  const map = new Map<string, string>();
  const creds = getWooCommerceCredentials();
  if (!creds) return cachedCustomerMap?.data || map;

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/customers?per_page=100`, {
      method: "GET",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      next: { revalidate: 600 },
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) return cachedCustomerMap?.data || map;
    const customers: any[] = await res.json();
    if (!Array.isArray(customers)) return cachedCustomerMap?.data || map;

    for (const c of customers) {
      const firstName = (c.first_name || "").trim();
      if (!firstName) continue;

      const formattedFirst = firstName.charAt(0).toUpperCase() + firstName.slice(1);

      if (c.email) {
        map.set(c.email.toLowerCase().trim(), formattedFirst);
        const localPart = c.email.split("@")[0].toLowerCase().trim();
        if (localPart) map.set(localPart, formattedFirst);
      }

      if (c.username) {
        map.set(c.username.toLowerCase().trim(), formattedFirst);
        if (c.username.includes("@")) {
          const uLocal = c.username.split("@")[0].toLowerCase().trim();
          if (uLocal) map.set(uLocal, formattedFirst);
        }
      }
    }

    cachedCustomerMap = {
      data: map,
      expiresAt: now + 10 * 60 * 1000, // 10 minutes TTL
    };

    return map;
  } catch (err) {
    console.warn("[WooCommerce Service] Failed to fetch customer first name map:", err);
    return cachedCustomerMap?.data || map;
  }
}

const cachedProductReviews = new Map<string, { data: WooReview[]; expiresAt: number }>();

/**
 * Fetches WooCommerce product reviews for a specific product along with upstream success status.
 * Skips the slow `/customers` lookup unless any review lacks a clean non-email reviewer name.
 */
export async function fetchWooProductReviewsWithStatus(
  productId: string | number,
  forceFresh = false
): Promise<{ reviews: WooReview[]; ok: boolean }> {
  const creds = getWooCommerceCredentials();
  const cleanId = parseStrictNumericId(productId);
  if (!creds || !cleanId) return { reviews: [], ok: false };

  const now = Date.now();
  const cached = cachedProductReviews.get(cleanId);
  if (!forceFresh && cached && cached.expiresAt > now) {
    return { reviews: cached.data, ok: true };
  }

  try {
    const res = await fetch(
      `${creds.baseUrl}/wp-json/wc/v3/products/reviews?product=${cleanId}&status=approved&per_page=100`,
      {
        method: "GET",
        headers: {
          Authorization: creds.authHeader,
          "Content-Type": "application/json",
        },
        ...(forceFresh ? { cache: "no-store" as const } : { next: { revalidate: 60 } }),
        signal: AbortSignal.timeout(12000),
      }
    );

    if (!res.ok) {
      return cached ? { reviews: cached.data, ok: true } : { reviews: [], ok: false };
    }
    const rawReviews: any[] = await res.json();
    if (!Array.isArray(rawReviews)) {
      return cached ? { reviews: cached.data, ok: true } : { reviews: [], ok: false };
    }

    const needsCustomerNameLookup = rawReviews.some((r: any) => {
      const name = typeof r?.reviewer === "string" ? r.reviewer.trim() : "";
      return !name || name.includes("@") || name.toLowerCase() === "verified customer";
    });

    let customerMap = new Map<string, string>();
    if (needsCustomerNameLookup) {
      try {
        customerMap = await Promise.race([
          getWooCustomerFirstNameMap(),
          new Promise<Map<string, string>>((resolve) =>
            setTimeout(() => resolve(new Map<string, string>()), 2500)
          ),
        ]);
      } catch {
        customerMap = new Map<string, string>();
      }
    }

    const reviews: WooReview[] = rawReviews.map((r: any) => {
      const rawEmail = (r.reviewer_email || r.reviewer || "").toLowerCase().trim();
      const localPart = rawEmail.includes("@") ? rawEmail.split("@")[0].trim() : rawEmail;

      let matchedFirstName = customerMap.get(rawEmail) || customerMap.get(localPart);

      // If no customer map hit, fallback to formatReviewerName
      if (!matchedFirstName) {
        matchedFirstName = formatReviewerName(r.reviewer);
      }

      return {
        id: r.id,
        date_created: r.date_created || r.date_created_gmt || new Date().toISOString(),
        reviewer: matchedFirstName,
        review: r.review || "",
        rating: typeof r.rating === "number" ? r.rating : parseInt(r.rating || "5", 10),
        verified: Boolean(r.verified),
      };
    });

    cachedProductReviews.set(cleanId, {
      data: reviews,
      expiresAt: now + 60 * 1000, // 60s TTL
    });

    return { reviews, ok: true };
  } catch (error) {
    console.warn(`[WooCommerce Service] Failed to fetch reviews for product ${productId}:`, error);
    return cached ? { reviews: cached.data, ok: true } : { reviews: [], ok: false };
  }
}

/**
 * Fetches WooCommerce product reviews for a specific product (Server-side only).
 */
export async function getWooProductReviews(
  productId: string | number,
  forceFresh = false
): Promise<WooReview[]> {
  const result = await fetchWooProductReviewsWithStatus(productId, forceFresh);
  return result.reviews;
}

let cachedReviewsMap: { data: Map<string, { rating: number; reviewCount: number }>; expiresAt: number } | null = null;

/**
 * Fetches approved review summaries across products with in-memory TTL caching.
 */
export async function getWooApprovedReviewsSummaryMap(forceFresh = false): Promise<Map<string, { rating: number; reviewCount: number }>> {
  const now = Date.now();
  if (!forceFresh && cachedReviewsMap && cachedReviewsMap.expiresAt > now) {
    return cachedReviewsMap.data;
  }

  const map = new Map<string, { rating: number; reviewCount: number }>();
  const creds = getWooCommerceCredentials();
  if (!creds) return cachedReviewsMap?.data || map;

  try {
    const res = await fetch(
      `${creds.baseUrl}/wp-json/wc/v3/products/reviews?status=approved&per_page=100`,
      {
        method: "GET",
        headers: {
          Authorization: creds.authHeader,
          "Content-Type": "application/json",
        },
        next: { revalidate: 300 },
        signal: AbortSignal.timeout(5000),
      }
    );

    if (!res.ok) return cachedReviewsMap?.data || map;
    const rawReviews: any[] = await res.json();
    if (!Array.isArray(rawReviews)) return cachedReviewsMap?.data || map;

    const stats = new Map<string, { sum: number; count: number }>();
    for (const r of rawReviews) {
      if (!r.product_id) continue;
      const pid = String(r.product_id);
      const rating = typeof r.rating === "number" ? r.rating : parseInt(r.rating || "5", 10);
      const current = stats.get(pid) || { sum: 0, count: 0 };
      stats.set(pid, { sum: current.sum + rating, count: current.count + 1 });
    }

    stats.forEach((val, pid) => {
      if (val.count > 0) {
        map.set(pid, {
          rating: val.sum / val.count,
          reviewCount: val.count,
        });
      }
    });

    cachedReviewsMap = {
      data: map,
      expiresAt: now + 5 * 60 * 1000, // 5 minutes TTL
    };

    return map;
  } catch (error) {
    console.warn("[WooCommerce Service] Failed to fetch reviews summary map:", error);
    return cachedReviewsMap?.data || map;
  }
}

export interface CreateWooReviewInput {
  productId: number;
  rating: number;
  review: string;
  reviewer: string;
  reviewerEmail: string;
}

export interface CreateWooReviewResult {
  success: boolean;
  message: string;
  review?: WooReview;
  status?: string;
}

/**
 * Posts a new WooCommerce product review (Server-side only).
 */
export async function createWooProductReview(
  input: CreateWooReviewInput
): Promise<CreateWooReviewResult> {
  const creds = getWooCommerceCredentials();
  const safeProductId = parseStrictNumericId(input.productId);
  if (!creds || !safeProductId) {
    return { success: false, message: "WooCommerce API service unavailable or invalid product ID." };
  }

  try {
    const res = await fetch(`${creds.baseUrl}/wp-json/wc/v3/products/reviews`, {
      method: "POST",
      headers: {
        Authorization: creds.authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        product_id: Number(safeProductId),
        rating: input.rating,
        review: input.review,
        reviewer: input.reviewer,
        reviewer_email: input.reviewerEmail,
      }),
      cache: "no-store",
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      return {
        success: false,
        message: data.message || `WooCommerce API error (Status ${res.status}).`,
      };
    }

    const status = data.status || "approved";
    const isApproved = status === "approved";

    return {
      success: true,
      status,
      message: isApproved
        ? "Your review has been submitted successfully."
        : "Your review has been submitted and is awaiting approval.",
      review: {
        id: data.id || Date.now(),
        date_created: data.date_created || new Date().toISOString(),
        reviewer: data.reviewer || input.reviewer,
        reviewer_email: data.reviewer_email || input.reviewerEmail,
        review: data.review || input.review,
        rating: typeof data.rating === "number" ? data.rating : input.rating,
        verified: Boolean(data.verified),
      },
    };
  } catch (error: any) {
    console.error("[WooCommerce Service] Failed to create product review:", error);
    return { success: false, message: "Unable to connect to WooCommerce review service." };
  }
}

export interface FetchWooCouponResult {
  found: boolean;
  coupon: WooCoupon | null;
  error?: boolean;
}

/**
 * Fetches an authoritative WooCommerce coupon by code (Server-side only).
 * Uses short-TTL Next.js caching on cart views and uncached live lookup during checkout.
 */
export async function getWooCouponByCode(
  code: string,
  forceFresh = false
): Promise<FetchWooCouponResult> {
  const cleanCode = typeof code === "string" ? code.trim() : "";
  const creds = getWooCommerceCredentials();
  if (!creds || !cleanCode) {
    return { found: false, coupon: null, error: !creds };
  }

  try {
    const res = await fetch(
      `${creds.baseUrl}/wp-json/wc/v3/coupons?code=${encodeURIComponent(cleanCode)}`,
      {
        method: "GET",
        headers: {
          Authorization: creds.authHeader,
          "Content-Type": "application/json",
        },
        ...(forceFresh ? { cache: "no-store" as const } : { next: { revalidate: 60 } }),
      }
    );

    if (!res.ok) {
      console.error(`[WooCommerce Service] Coupon lookup failed for ${cleanCode} (HTTP ${res.status})`);
      return { found: false, coupon: null, error: true };
    }

    const list: WooCoupon[] = await res.json();
    if (!Array.isArray(list) || list.length === 0) {
      return { found: false, coupon: null, error: false };
    }

    const exact =
      list.find((c) => c.code && c.code.trim().toUpperCase() === cleanCode.toUpperCase()) || list[0];

    return { found: true, coupon: exact, error: false };
  } catch (err) {
    console.error(
      `[WooCommerce Service] Coupon fetch exception for ${cleanCode}:`,
      err instanceof Error ? err.message : err
    );
    return { found: false, coupon: null, error: true };
  }
}

/**
 * Resolves live WooCommerce coupon metadata and categories for active Firestore offers in parallel.
 */
export async function fetchOfferCouponsAndCategories(
  offers: HomepageOffer[],
  forceFresh = false
): Promise<{
  couponsByCode: Record<string, WooCoupon | null>;
  couponErrorsByCode: Record<string, boolean>;
  categories: WooCategory[];
}> {
  const activeCodes = Array.from(
    new Set(
      (offers || [])
        .filter((o) => o && o.isEnabled && o.code && o.code.trim().length > 0)
        .map((o) => o.code.trim().toUpperCase())
    )
  );

  const [categories, ...couponResults] = await Promise.all([
    getWooCategories(forceFresh),
    ...activeCodes.map(async (code) => ({
      code,
      result: await getWooCouponByCode(code, forceFresh),
    })),
  ]);

  const couponsByCode: Record<string, WooCoupon | null> = {};
  const couponErrorsByCode: Record<string, boolean> = {};

  for (const entry of couponResults) {
    couponsByCode[entry.code] = entry.result.coupon;
    if (entry.result.error) {
      couponErrorsByCode[entry.code] = true;
    }
  }

  return {
    couponsByCode,
    couponErrorsByCode,
    categories,
  };
}

