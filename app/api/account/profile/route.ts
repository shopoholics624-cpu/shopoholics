import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { AUTH_COOKIE_NAME, getAuthenticatedCustomerSession, encryptSessionPayload } from "@/lib/auth";
import { getDb } from "@/lib/firebase-admin";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

const AddressFieldsSchema = z.object({
  firstName: z.string().trim().max(80).optional(),
  lastName: z.string().trim().max(80).optional(),
  company: z.string().trim().max(120).optional(),
  address1: z.string().trim().max(250).optional(),
  address2: z.string().trim().max(250).optional(),
  city: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  postcode: z.string().trim().max(20).optional(),
  country: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(30).optional(),
});

const ProfileUpdateSchema = z.object({
  firstName: z.string().trim().min(1, "First name cannot be empty.").max(80).optional(),
  lastName: z.string().trim().min(1, "Last name cannot be empty.").max(80).optional(),
  email: z.string().trim().email("Please enter a valid email address.").max(254).optional(),
  phone: z.string().trim().max(30).optional(),
  emailVerificationToken: z.string().trim().min(1).max(256).optional(),
  billing: AddressFieldsSchema.optional(),
  shipping: AddressFieldsSchema.optional(),
});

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

function isFirestoreConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_PROJECT_ID &&
      process.env.FIREBASE_CLIENT_EMAIL &&
      process.env.FIREBASE_PRIVATE_KEY
  );
}

/**
 * Verifies a pending email change against Firestore before updating the customer's account email.
 * Fails closed whenever verification state is missing, expired, unverified, or mismatched.
 */
async function verifyPendingEmailChange(
  customerId: number,
  targetEmail: string,
  verificationToken?: string
): Promise<boolean> {
  if (!isFirestoreConfigured()) {
    return false;
  }

  try {
    const db = getDb();
    const snap = await db.collection("email_change_verifications").doc(`cust_${customerId}`).get();
    if (!snap.exists) return false;

    const data = snap.data();
    if (!data) return false;
    if (Number(data.customerId) !== customerId) return false;
    if (typeof data.pendingEmail !== "string" || data.pendingEmail.trim().toLowerCase() !== targetEmail) {
      return false;
    }
    if (typeof data.expiresAt !== "number" || Date.now() > data.expiresAt) {
      return false;
    }

    if (data.verified === true) {
      return true;
    }

    if (verificationToken && typeof data.tokenHash === "string" && data.tokenHash.length === 64) {
      const providedHash = crypto.createHash("sha256").update(verificationToken).digest("hex");
      const a = Buffer.from(providedHash, "hex");
      const b = Buffer.from(data.tokenHash, "hex");
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    }

    return false;
  } catch (err) {
    console.error("[Profile API] Email verification lookup error:", err);
    return false;
  }
}

export async function PUT(request: NextRequest) {
  try {
    // 1. Validate Authenticated Customer Session
    const session = await getAuthenticatedCustomerSession();
    if (!session || !session.customerId) {
      return NextResponse.json(
        { success: false, message: "Unauthorized customer session." },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const credentials = getWooCredentials();
    if (!credentials) {
      return NextResponse.json(
        { success: false, message: "WooCommerce API credentials are not configured server-side." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    const rawBody = await request.json().catch(() => null);
    const parsed = ProfileUpdateSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          message: parsed.error.issues[0]?.message || "Invalid profile update payload.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { firstName, lastName, email, phone, emailVerificationToken, billing, shipping } = parsed.data;

    // 2. Fetch Existing Customer Record from WooCommerce to Merge Safely
    const currentCustRes = await fetch(
      `${credentials.baseUrl}/wp-json/wc/v3/customers/${session.customerId}`,
      {
        headers: { Authorization: credentials.authHeader },
        cache: "no-store",
      }
    );

    if (!currentCustRes.ok) {
      return NextResponse.json(
        { success: false, message: "Unable to load customer record from WooCommerce." },
        { status: currentCustRes.status, headers: NO_STORE_HEADERS }
      );
    }

    const currentCustomer = await currentCustRes.json();
    const currentBilling = currentCustomer.billing || {};
    const currentShipping = currentCustomer.shipping || {};

    // 3. Authoritative Email Change Validation & Verification Enforcement
    const currentEmail = (currentCustomer.email || session.email || "").trim().toLowerCase();
    let cleanEmail = currentEmail;
    let isVerifiedEmailChange = false;

    if (email && email.toLowerCase() !== currentEmail) {
      const requestedEmail = email.toLowerCase();

      // Check if another customer is already using this email in WooCommerce
      const checkRes = await fetch(
        `${credentials.baseUrl}/wp-json/wc/v3/customers?email=${encodeURIComponent(requestedEmail)}`,
        {
          headers: { Authorization: credentials.authHeader },
          cache: "no-store",
        }
      );

      if (checkRes.ok) {
        const existingCustomers = await checkRes.json();
        if (
          Array.isArray(existingCustomers) &&
          existingCustomers.some((c: any) => Number(c.id) !== Number(session.customerId))
        ) {
          return NextResponse.json(
            { success: false, message: "That email address is already in use." },
            { status: 409, headers: NO_STORE_HEADERS }
          );
        }
      }

      // Require server-side email verification before changing the customer's email address
      const verified = await verifyPendingEmailChange(
        Number(session.customerId),
        requestedEmail,
        emailVerificationToken
      );

      if (!verified) {
        return NextResponse.json(
          {
            success: false,
            requireEmailVerification: true,
            message: "Email verification is required before changing your account email address.",
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }

      cleanEmail = requestedEmail;
      isVerifiedEmailChange = true;
    }

    // 4. Construct Precise WooCommerce Customer Update Payload
    const newFirstName = firstName !== undefined ? firstName : (currentCustomer.first_name || session.firstName);
    const newLastName = lastName !== undefined ? lastName : (currentCustomer.last_name || session.lastName);
    const newPhone = phone !== undefined ? phone : (currentBilling.phone || "");

    const updatePayload: any = {
      first_name: newFirstName,
      last_name: newLastName,
      email: cleanEmail,
      billing: {
        first_name: billing?.firstName ? billing.firstName : (newFirstName || currentBilling.first_name || ""),
        last_name: billing?.lastName ? billing.lastName : (newLastName || currentBilling.last_name || ""),
        company: billing?.company !== undefined ? billing.company : (currentBilling.company || ""),
        address_1: billing?.address1 !== undefined ? billing.address1 : (currentBilling.address_1 || ""),
        address_2: billing?.address2 !== undefined ? billing.address2 : (currentBilling.address_2 || ""),
        city: billing?.city !== undefined ? billing.city : (currentBilling.city || ""),
        state: billing?.state !== undefined ? billing.state : (currentBilling.state || ""),
        postcode: billing?.postcode !== undefined ? billing.postcode : (currentBilling.postcode || ""),
        country: billing?.country ? (billing.country === "India" ? "IN" : billing.country) : (currentBilling.country || "IN"),
        email: cleanEmail,
        phone: billing?.phone ? billing.phone : newPhone,
      },
      shipping: {
        first_name: shipping?.firstName ? shipping.firstName : (newFirstName || currentShipping.first_name || ""),
        last_name: shipping?.lastName ? shipping.lastName : (newLastName || currentShipping.last_name || ""),
        company: shipping?.company !== undefined ? shipping.company : (currentShipping.company || ""),
        address_1: shipping?.address1 !== undefined ? shipping.address1 : (currentShipping.address_1 || ""),
        address_2: shipping?.address2 !== undefined ? shipping.address2 : (currentShipping.address_2 || ""),
        city: shipping?.city !== undefined ? shipping.city : (currentShipping.city || ""),
        state: shipping?.state !== undefined ? shipping.state : (currentShipping.state || ""),
        postcode: shipping?.postcode !== undefined ? shipping.postcode : (currentShipping.postcode || ""),
        country: shipping?.country ? (shipping.country === "India" ? "IN" : shipping.country) : (currentShipping.country || "IN"),
        phone: shipping?.phone ? shipping.phone : newPhone,
      },
    };

    // 5. Send PUT Request Server-Side to WooCommerce
    const updateRes = await fetch(
      `${credentials.baseUrl}/wp-json/wc/v3/customers/${session.customerId}`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: credentials.authHeader,
        },
        body: JSON.stringify(updatePayload),
        cache: "no-store",
      }
    );

    if (!updateRes.ok) {
      const errData = await updateRes.json().catch(() => ({}));
      console.error("[WooCommerce Customer PUT Error]:", errData);
      return NextResponse.json(
        { success: false, message: "Unable to save your changes. Please try again." },
        { status: updateRes.status, headers: NO_STORE_HEADERS }
      );
    }

    // Consume email verification record after successful update
    if (isVerifiedEmailChange && isFirestoreConfigured()) {
      try {
        await getDb().collection("email_change_verifications").doc(`cust_${session.customerId}`).delete();
      } catch {
        // Non-blocking cleanup
      }
    }

    // 6. Fetch Fresh Customer Record from WooCommerce
    const freshRes = await fetch(
      `${credentials.baseUrl}/wp-json/wc/v3/customers/${session.customerId}`,
      {
        headers: { Authorization: credentials.authHeader },
        cache: "no-store",
      }
    );

    const freshCustomer = freshRes.ok ? await freshRes.json() : await updateRes.json();

    // 7. Update Encrypted Session Cookie with Fresh Identity Data
    const updatedSessionToken = encryptSessionPayload({
      customerId: session.customerId,
      email: freshCustomer.email,
      firstName: freshCustomer.first_name || newFirstName,
      lastName: freshCustomer.last_name || newLastName,
      createdAt: session.createdAt || Date.now(),
      rememberMe: Boolean(session.rememberMe),
    });

    const cookieStore = await cookies();
    cookieStore.set(AUTH_COOKIE_NAME, updatedSessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: session.rememberMe ? 30 * 24 * 60 * 60 : 7 * 24 * 60 * 60,
      path: "/",
    });

    return NextResponse.json(
      {
        success: true,
        message: "Customer account details saved successfully.",
        customer: {
          id: freshCustomer.id,
          email: freshCustomer.email,
          firstName: freshCustomer.first_name,
          lastName: freshCustomer.last_name,
          displayName: `${freshCustomer.first_name || ""} ${freshCustomer.last_name || ""}`.trim() || freshCustomer.username,
          phone: freshCustomer.billing?.phone || "",
          billing: freshCustomer.billing || {},
          shipping: freshCustomer.shipping || {},
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.error("[Update Profile API Exception]:", error);
    return NextResponse.json(
      { success: false, message: "Unable to save your changes. Please try again." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  return PUT(request);
}
