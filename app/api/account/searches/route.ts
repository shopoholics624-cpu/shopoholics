import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "crypto";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import { readRecentSearches, addRecentSearch, clearRecentSearches, removeRecentSearch } from "@/lib/searches-store";
import { getWooProducts, getWooCategories } from "@/lib/woocommerce";

const SEARCH_SESSION_COOKIE = "shopoholics_search_session";
const GUEST_SEARCH_SESSION_REGEX =
  /^search_sess_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{10,16}_[a-z0-9]{1,12})$/i;

function isValidGuestSearchSessionId(value: string): boolean {
  return typeof value === "string" && value.length <= 80 && GUEST_SEARCH_SESSION_REGEX.test(value);
}

function buildInvalidGuestSearchResponse() {
  const response = NextResponse.json(
    { success: false, message: "Invalid guest session cookie.", searches: [], trending: [] },
    { status: 400 }
  );
  response.cookies.set(SEARCH_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}

async function resolveSearchKey(): Promise<{
  key: string;
  isNewGuest: boolean;
  guestSessionId: string;
  invalidGuestCookie: boolean;
}> {
  const cookieStore = await cookies();
  const customerSession = await getAuthenticatedCustomerSession();

  if (customerSession && customerSession.customerId) {
    return {
      key: `cust_${customerSession.customerId}`,
      isNewGuest: false,
      guestSessionId: "",
      invalidGuestCookie: false,
    };
  }

  const existingGuest = cookieStore.get(SEARCH_SESSION_COOKIE)?.value;
  if (existingGuest !== undefined && existingGuest !== "") {
    if (!isValidGuestSearchSessionId(existingGuest)) {
      return {
        key: "",
        isNewGuest: false,
        guestSessionId: "",
        invalidGuestCookie: true,
      };
    }

    return {
      key: `guest_${existingGuest}`,
      isNewGuest: false,
      guestSessionId: existingGuest,
      invalidGuestCookie: false,
    };
  }

  const guestSessionId = `search_sess_${crypto.randomUUID()}`;
  return {
    key: `guest_${guestSessionId}`,
    isNewGuest: true,
    guestSessionId,
    invalidGuestCookie: false,
  };
}

/**
 * Generates dynamic trending keywords from live catalog categories, brands and top products.
 */
async function getDynamicTrendingKeywords(): Promise<string[]> {
  try {
    const [productsResult, categories] = await Promise.all([
      getWooProducts({ per_page: 20 }),
      getWooCategories(),
    ]);

    const candidates = new Set<string>();

    // 1. Add categories with available products
    if (Array.isArray(categories)) {
      categories
        .filter((c) => (c.count || 0) > 0 && c.name && c.name.toLowerCase() !== "uncategorized")
        .slice(0, 4)
        .forEach((c) => candidates.add(c.name.trim()));
    }

    // 2. Add prominent product titles and brands from getWooProducts().products
    const productList = Array.isArray((productsResult as any)?.products)
      ? (productsResult as any).products
      : Array.isArray(productsResult)
        ? productsResult
        : [];

    productList.slice(0, 8).forEach((p: any) => {
      if (p?.brand && typeof p.brand === "string" && p.brand.trim()) {
        candidates.add(p.brand.trim());
      }
      if (p?.title && typeof p.title === "string" && p.title.trim().length <= 30) {
        candidates.add(p.title.trim());
      }
    });

    const list = Array.from(candidates).filter((t) => t.length > 2 && t.length < 35);
    return list.slice(0, 8);
  } catch (err) {
    console.warn("[SearchesAPI] Trending keywords fallback error:", err instanceof Error ? err.message : "unknown");
    return [];
  }
}

/**
 * GET /api/account/searches
 * Returns recent searches for the customer/guest and live trending catalog keywords.
 */
export async function GET() {
  try {
    const { key, isNewGuest, guestSessionId, invalidGuestCookie } = await resolveSearchKey();
    if (invalidGuestCookie) {
      return buildInvalidGuestSearchResponse();
    }
    const [searches, trending] = await Promise.all([
      readRecentSearches(key),
      getDynamicTrendingKeywords(),
    ]);

    const response = NextResponse.json({
      success: true,
      searches,
      trending,
    });

    if (isNewGuest && guestSessionId) {
      response.cookies.set(SEARCH_SESSION_COOKIE, guestSessionId, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * 30, // 30 days
        path: "/",
      });
    }

    return response;
  } catch (err) {
    console.error("[SearchesAPI/GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json({ success: false, searches: [], trending: [] }, { status: 500 });
  }
}

/**
 * POST /api/account/searches
 * Saves a new search term for the customer/guest into Firestore.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const term = typeof body?.term === "string" ? body.term : "";
    if (!term.trim()) {
      return NextResponse.json({ success: false, message: "Search term is required" }, { status: 400 });
    }

    const { key, isNewGuest, guestSessionId, invalidGuestCookie } = await resolveSearchKey();
    if (invalidGuestCookie) {
      return buildInvalidGuestSearchResponse();
    }
    const searches = await addRecentSearch(key, term);

    const response = NextResponse.json({
      success: true,
      searches,
    });

    if (isNewGuest && guestSessionId) {
      response.cookies.set(SEARCH_SESSION_COOKIE, guestSessionId, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        maxAge: 60 * 60 * 24 * 30,
        path: "/",
      });
    }

    return response;
  } catch (err) {
    console.error("[SearchesAPI/POST] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json({ success: false, message: "Failed to save search history." }, { status: 500 });
  }
}

/**
 * DELETE /api/account/searches
 * Clears all recent searches or deletes a specific term if ?term=... is provided.
 */
export async function DELETE(req: NextRequest) {
  try {
    const { key, invalidGuestCookie } = await resolveSearchKey();
    if (invalidGuestCookie) {
      return buildInvalidGuestSearchResponse();
    }
    const { searchParams } = new URL(req.url);
    const term = searchParams.get("term")?.trim();

    if (term) {
      const updated = await removeRecentSearch(key, term);
      return NextResponse.json({ success: true, searches: updated });
    }

    await clearRecentSearches(key);
    return NextResponse.json({ success: true, searches: [] });
  } catch (err) {
    console.error("[SearchesAPI/DELETE] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json({ success: false, message: "Failed to clear search history." }, { status: 500 });
  }
}
