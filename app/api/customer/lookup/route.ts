import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedCustomerSession } from "@/lib/auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function getWooCredentials() {
  const url = process.env.WOOCOMMERCE_URL;
  const key = process.env.WOOCOMMERCE_CONSUMER_KEY;
  const secret = process.env.WOOCOMMERCE_CONSUMER_SECRET;

  if (!url || !key || !secret) return null;
  return {
    baseUrl: url.replace(/\/+$/, ""),
    authHeader: `Basic ${Buffer.from(`${key}:${secret}`).toString("base64")}`,
  };
}

export interface ExtractedCustomerDetails {
  firstName: string;
  lastName: string;
  fullName: string;
  email: string;
  phone: string;
  company?: string;
  address1: string;
  address2?: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
}

function parseCustomerRecord(c: any): ExtractedCustomerDetails {
  const billing = c.billing || {};
  const shipping = c.shipping || {};

  const firstName =
    c.first_name || billing.first_name || shipping.first_name || "";
  const lastName =
    c.last_name || billing.last_name || shipping.last_name || "";
  const email = c.email || billing.email || "";
  const phone = billing.phone || c.phone || "";
  const company = billing.company || shipping.company || "";
  const address1 =
    billing.address_1 || shipping.address_1 || "";
  const address2 =
    billing.address_2 || shipping.address_2 || "";
  const city = billing.city || shipping.city || "";
  const state = billing.state || shipping.state || "";
  const postcode = billing.postcode || shipping.postcode || "";
  const country = billing.country || shipping.country || "India";

  return {
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim() || c.username || "",
    email,
    phone,
    company,
    address1,
    address2,
    city,
    state,
    postcode,
    country,
  };
}

/**
 * GET /api/customer/lookup - Fetch ONLY the authenticated customer's own profile details.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId) {
      return NextResponse.json(
        {
          success: false,
          message: "Authentication required to access customer details.",
        },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const authenticatedId = Number(session.customerId);
    if (!Number.isInteger(authenticatedId) || authenticatedId <= 0) {
      return NextResponse.json(
        {
          success: false,
          message: "Authentication required to access customer details.",
        },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(request.url);
    const requestedId =
      searchParams.get("customerId")?.trim() ||
      searchParams.get("id")?.trim() ||
      "";
    const query =
      searchParams.get("query")?.trim() ||
      searchParams.get("email")?.trim() ||
      "";

    // Block any attempt to target another customer ID via query parameters
    if (requestedId && requestedId !== String(authenticatedId)) {
      return NextResponse.json(
        {
          success: false,
          message: "Forbidden: You are only authorized to access your own customer profile.",
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const credentials = getWooCredentials();
    let customerDetails: ExtractedCustomerDetails | null = null;
    let source = "session_fallback";

    if (credentials) {
      const res = await fetch(
        `${credentials.baseUrl}/wp-json/wc/v3/customers/${authenticatedId}`,
        {
          headers: { Authorization: credentials.authHeader },
          cache: "no-store",
        }
      );

      if (res.ok) {
        const customerData = await res.json();
        if (Number(customerData?.id) !== authenticatedId) {
          return NextResponse.json(
            {
              success: false,
              message: "Forbidden: Customer record mismatch.",
            },
            { status: 403, headers: NO_STORE_HEADERS }
          );
        }
        customerDetails = parseCustomerRecord(customerData);
        source = "session_profile";
      }
    }

    if (!customerDetails) {
      customerDetails = {
        firstName: session.firstName || "",
        lastName: session.lastName || "",
        fullName: `${session.firstName || ""} ${session.lastName || ""}`.trim(),
        email: session.email,
        phone: "",
        company: "",
        address1: "",
        address2: "",
        city: "",
        state: "",
        postcode: "",
        country: "India",
      };
    }

    // Reject query parameters that do not match the authenticated customer's own email or phone
    if (query) {
      const normalizedQuery = query.toLowerCase();
      const ownEmail = (customerDetails.email || session.email || "").trim().toLowerCase();
      const ownPhoneDigits = (customerDetails.phone || "").replace(/\D/g, "");
      const queryDigits = query.replace(/\D/g, "");

      const matchesOwnEmail = Boolean(ownEmail && normalizedQuery === ownEmail);
      const matchesOwnPhone = Boolean(ownPhoneDigits && queryDigits && queryDigits === ownPhoneDigits);

      if (!matchesOwnEmail && !matchesOwnPhone) {
        return NextResponse.json(
          {
            success: false,
            message: "Forbidden: Arbitrary customer lookup is not permitted.",
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
    }

    return NextResponse.json(
      {
        success: true,
        source,
        customer: customerDetails,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error: any) {
    console.error("[API /api/customer/lookup GET Error]:", error);
    return NextResponse.json(
      { success: false, message: "An error occurred while looking up customer details." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
