import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import crypto from "crypto";
import { getWooProductById, parseStrictNumericId } from "@/lib/woocommerce";
import { getAuthenticatedCustomerSession } from "@/lib/auth";
import {
  readWishlistFromFile,
  writeWishlistToFile,
  deleteWishlistFile,
} from "@/lib/wishlist-store";
import { Product } from "@/types/product";

const WISHLIST_SESSION_COOKIE_NAME = "shopoholics_wishlist_session";
const GUEST_WISHLIST_SESSION_REGEX =
  /^wishlist_sess_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{10,16}_[a-z0-9]{1,12})$/i;

function isValidGuestWishlistSessionId(value: string): boolean {
  return typeof value === "string" && value.length <= 80 && GUEST_WISHLIST_SESSION_REGEX.test(value);
}

function buildInvalidGuestWishlistResponse() {
  const response = NextResponse.json(
    { success: false, message: "Invalid guest session cookie.", wishlistIds: [], items: [] },
    { status: 400 }
  );
  response.cookies.set(WISHLIST_SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return response;
}

interface ResolvedWishlistContext {
  wishlistKey: string;
  customerId: number | null;
  guestSessionId: string;
  isNewGuestSession: boolean;
  invalidGuestCookie: boolean;
}

/**
 * Resolves the authenticated customer wishlist key or guest session wishlist key.
 * 
 * Authenticated Customer (e.g. Customer ID #3):
 * - Wishlist Key: "cust_3"
 * - Stored in Firestore doc: "wishlists/cust_3"
 * 
 * Guest Customer:
 * - Session ID: "wishlist_sess_..."
 * - Wishlist Key: "guest_wishlist_sess_..."
 * - Stored in Firestore doc: "wishlists/guest_wishlist_sess_..."
 */
async function resolveWishlistContext(): Promise<ResolvedWishlistContext> {
  const cookieStore = await cookies();
  const customerSession = await getAuthenticatedCustomerSession();

  if (customerSession && customerSession.customerId) {
    const custId = customerSession.customerId;
    return {
      wishlistKey: `cust_${custId}`,
      customerId: custId,
      guestSessionId: "",
      isNewGuestSession: false,
      invalidGuestCookie: false,
    };
  }

  // Guest Wishlist Session
  const existingGuestSession = cookieStore.get(WISHLIST_SESSION_COOKIE_NAME)?.value;
  if (existingGuestSession !== undefined && existingGuestSession !== "") {
    if (!isValidGuestWishlistSessionId(existingGuestSession)) {
      return {
        wishlistKey: "",
        customerId: null,
        guestSessionId: "",
        isNewGuestSession: false,
        invalidGuestCookie: true,
      };
    }

    return {
      wishlistKey: `guest_${existingGuestSession}`,
      customerId: null,
      guestSessionId: existingGuestSession,
      isNewGuestSession: false,
      invalidGuestCookie: false,
    };
  }

  const guestSessionId = `wishlist_sess_${crypto.randomUUID()}`;
  return {
    wishlistKey: `guest_${guestSessionId}`,
    customerId: null,
    guestSessionId,
    isNewGuestSession: true,
    invalidGuestCookie: false,
  };
}

/**
 * Fetches current authoritative WooCommerce product objects for a list of product IDs.
 * Out-of-stock products remain in the wishlist with inStock: false.
 * Deleted products in WooCommerce are automatically excluded.
 */
async function fetchAuthoritativeWishlistProducts(
  ids: string[]
): Promise<{ products: Product[]; validIds: string[] }> {
  const uniqueIds = Array.from(
    new Set(ids.map((id) => parseStrictNumericId(id)).filter((id): id is string => id !== null))
  );
  if (uniqueIds.length === 0) return { products: [], validIds: [] };

  const results = await Promise.all(
    uniqueIds.map(async (id) => {
      try {
        const prod = await getWooProductById(id);
        return prod;
      } catch {
        return null;
      }
    })
  );

  const validProducts = results.filter((p): p is Product => p !== null);
  const validIds = validProducts.map((p) => String(p.id));

  return { products: validProducts, validIds };
}

/**
 * GET /api/wishlist - Fetch customer-specific persistent wishlist items and authoritative WooCommerce products
 */
export async function GET() {
  try {
    const context = await resolveWishlistContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestWishlistResponse();
    }

    // Read persistent product IDs directly from disk for the resolved context
    const storedIds = await readWishlistFromFile(context.wishlistKey);
    const { products, validIds } = await fetchAuthoritativeWishlistProducts(storedIds);

    // If any product was deleted from WooCommerce, sync valid IDs back to disk file
    if (validIds.length !== storedIds.length) {
      await writeWishlistToFile(context.wishlistKey, validIds);
    }

    const response = NextResponse.json({
      success: true,
      wishlistKey: context.wishlistKey,
      customerId: context.customerId,
      wishlistIds: validIds,
      items: products,
    });

    if (context.isNewGuestSession && context.guestSessionId) {
      response.cookies.set(WISHLIST_SESSION_COOKIE_NAME, context.guestSessionId, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 30, // 30 days
      });
    }

    return response;
  } catch (error) {
    console.error("[API /api/wishlist GET Error]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to load wishlist. Please try again.", wishlistIds: [], items: [] },
      { status: 500 }
    );
  }
}

/**
 * POST /api/wishlist - Add, remove, toggle, clear or merge wishlist items for the authenticated customer
 */
export async function POST(request: NextRequest) {
  try {
    const context = await resolveWishlistContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestWishlistResponse();
    }
    const body = await request.json();
    const { action = "toggle", productId, guestIds } = body;

    if (!context.customerId && action !== "merge") {
      return NextResponse.json(
        { success: false, requireAuth: true, message: "Authentication required to modify your wishlist." },
        { status: 401 }
      );
    }

    let currentIds = await readWishlistFromFile(context.wishlistKey);

    if (action === "merge") {
      if (guestIds !== undefined) {
        if (!Array.isArray(guestIds)) {
          return NextResponse.json(
            { success: false, message: "Invalid wishlist merge payload." },
            { status: 400 }
          );
        }
        const safeGuestIds: string[] = [];
        for (const rawId of guestIds) {
          const safeId = parseStrictNumericId(rawId);
          if (!safeId) {
            return NextResponse.json(
              { success: false, message: "Invalid product ID in wishlist. Must be a positive integer." },
              { status: 400 }
            );
          }
          safeGuestIds.push(safeId);
        }
        const merged = Array.from(new Set([...currentIds, ...safeGuestIds]));
        currentIds = merged;
      }
    } else if (action !== "clear") {
      const pId = parseStrictNumericId(productId);
      if (!pId) {
        return NextResponse.json(
          { success: false, message: "Invalid product ID. Must be a positive integer." },
          { status: 400 }
        );
      }
      if (action === "add") {
        if (!currentIds.includes(pId)) currentIds.push(pId);
      } else if (action === "remove") {
        currentIds = currentIds.filter((id) => id !== pId);
      } else if (action === "toggle") {
        if (currentIds.includes(pId)) {
          currentIds = currentIds.filter((id) => id !== pId);
        } else {
          currentIds.push(pId);
        }
      }
    } else if (action === "clear") {
      currentIds = [];
    }

    await writeWishlistToFile(context.wishlistKey, currentIds);
    const { products, validIds } = await fetchAuthoritativeWishlistProducts(currentIds);

    if (validIds.length !== currentIds.length) {
      await writeWishlistToFile(context.wishlistKey, validIds);
    }

    return NextResponse.json({
      success: true,
      wishlistKey: context.wishlistKey,
      customerId: context.customerId,
      wishlistIds: validIds,
      items: products,
    });
  } catch (error) {
    console.error("[API /api/wishlist POST Error]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to update wishlist. Please try again." },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/wishlist - Clear customer wishlist
 */
export async function DELETE() {
  try {
    const context = await resolveWishlistContext();
    if (context.invalidGuestCookie) {
      return buildInvalidGuestWishlistResponse();
    }
    await deleteWishlistFile(context.wishlistKey);

    return NextResponse.json({
      success: true,
      wishlistKey: context.wishlistKey,
      customerId: context.customerId,
      wishlistIds: [],
      items: [],
    });
  } catch (error) {
    console.error("[API /api/wishlist DELETE Error]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to clear wishlist." },
      { status: 500 }
    );
  }
}
