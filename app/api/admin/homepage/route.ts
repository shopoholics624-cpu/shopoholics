import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getHomepageConfig, saveHomepageConfig } from "@/lib/homepage-store";
import { HomepageConfig } from "@/types/homepage";
import { getAuthenticatedAdminSession } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const APPROVED_RELATIVE_PATH_REGEX =
  /^\/(?:$|shop(?:[/?#].*)?$|products?(?:\/.*)?$|categor(?:y|ies)(?:\/.*)?$|cart(?:[/?#].*)?$|wishlist(?:[/?#].*)?$|compare(?:[/?#].*)?$|account(?:\/.*)?$|store-locations(?:[/?#].*)?$|about(?:[/?#].*)?$|contact(?:[/?#].*)?$|faq(?:[/?#].*)?$|offers(?:[/?#].*)?$|deals(?:[/?#].*)?$|images\/.*|wp-content\/uploads\/.*|logo[^\s]*\.(?:png|jpg|jpeg|webp|svg)$)/i;

const CLEAN_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,149}$/;

function hasUnsafeControlOrScheme(value: string): boolean {
  if (/[\x00-\x1f\x7f\\]/.test(value)) return true;
  if (/(?:javascript|vbscript|data|file):/i.test(value)) return true;
  return false;
}

function isSafeHomepageUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || hasUnsafeControlOrScheme(trimmed)) {
    return false;
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return false;
    return APPROVED_RELATIVE_PATH_REGEX.test(trimmed);
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

const requiredSafeUrlSchema = z
  .string()
  .trim()
  .min(1, "URL is required")
  .refine(isSafeHomepageUrl, {
    message: "Only safe HTTPS URLs or approved relative paths are allowed.",
  });

const optionalSafeUrlSchema = z
  .string()
  .trim()
  .refine((val) => val === "" || isSafeHomepageUrl(val), {
    message: "Only safe HTTPS URLs or approved relative paths are allowed.",
  })
  .optional();

const HeroSlideSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    title: z.string().max(300),
    alt: z.string().max(500).optional().default(""),
    desktopImage: requiredSafeUrlSchema,
    desktopMediaId: z.number().int().nonnegative().optional(),
    mobileImage: optionalSafeUrlSchema,
    mobileMediaId: z.number().int().nonnegative().optional(),
    redirectType: z.enum(["product", "category", "shop", "custom", "none"]),
    redirectValue: z.string().trim().max(2048).optional(),
    order: z.number().int().min(0).max(10000),
    isEnabled: z.boolean(),
    createdAt: z.string().max(100).optional(),
    updatedAt: z.string().max(100).optional(),
  })
  .superRefine((slide, ctx) => {
    const val = (slide.redirectValue || "").trim();
    if (!val) return;
    if (hasUnsafeControlOrScheme(val) || val.startsWith("//")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["redirectValue"],
        message: "Redirect target contains an unsafe URL scheme or path.",
      });
      return;
    }
    if (slide.redirectType === "custom") {
      if (!isSafeHomepageUrl(val)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["redirectValue"],
          message: "Custom redirect must be a safe HTTPS URL or approved relative path.",
        });
      }
    } else if (!CLEAN_SLUG_REGEX.test(val) && !isSafeHomepageUrl(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["redirectValue"],
        message: "Redirect target must be a valid slug, safe HTTPS URL, or approved relative path.",
      });
    }
  });

const AnnouncementItemSchema = z.object({
  id: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).max(500),
  link: optionalSafeUrlSchema,
  order: z.number().int().min(0).max(10000),
  isEnabled: z.boolean(),
});

const HomepageOfferSchema = z.object({
  id: z.string().trim().min(1).max(120),
  title: z.string().max(300),
  tagline: z.string().max(500),
  badge: z.string().max(100),
  code: z.string().max(100),
  discountType: z.enum(["percent", "fixed"]),
  discountAmount: z.number().min(0).max(10000000),
  applyTo: z.enum(["entire_store", "category", "products"]).optional(),
  image: optionalSafeUrlSchema,
  mediaId: z.number().int().nonnegative().optional(),
  targetCategory: z.string().max(200).optional(),
  targetProduct: z.string().max(200).optional(),
  targetProductIds: z.array(z.number().int().positive()).max(500).optional(),
  targetProducts: z
    .array(
      z.object({
        id: z.number().int().positive(),
        name: z.string().max(300),
        slug: z.string().max(300),
      })
    )
    .max(500)
    .optional(),
  usageRule: z.enum(["unlimited", "once_per_customer", "once_per_order", "first_order_only"]).optional(),
  maxEligibleQuantity: z.number().int().nonnegative().nullable().optional(),
  ctaHref: optionalSafeUrlSchema,
  startDate: z.string().max(100).optional(),
  expiryDate: z.string().max(100).optional(),
  isEnabled: z.boolean(),
  order: z.number().int().min(0).max(10000),
});

const HomepageCardSchema = z.object({
  id: z.string().trim().min(1).max(120),
  section: z.enum(["category_slider", "bento"]),
  slotName: z.string().max(200),
  title: z.string().max(300),
  subtitle: z.string().max(300).optional(),
  badge: z.string().max(100).optional(),
  image: z
    .string()
    .trim()
    .refine((val) => val === "" || isSafeHomepageUrl(val), {
      message: "Card image must be a safe HTTPS URL or approved relative path.",
    }),
  mediaId: z.number().int().nonnegative().optional(),
  categorySlug: z.string().max(200).optional(),
  productSlug: z.string().max(200).optional(),
  productId: z.number().int().positive().optional(),
  ctaText: z.string().max(100).optional(),
  ctaHref: optionalSafeUrlSchema,
  isEnabled: z.boolean(),
  order: z.number().int().min(0).max(10000),
});

const HomepageConfigSchema = z
  .object({
    heroSlides: z.array(HeroSlideSchema).max(50).optional(),
    announcements: z.array(AnnouncementItemSchema).max(50).optional(),
    offers: z.array(HomepageOfferSchema).max(50).optional(),
    cards: z.array(HomepageCardSchema).max(100).optional(),
    updatedAt: z.string().max(100).optional(),
  })
  .refine(
    (d) =>
      d.heroSlides !== undefined ||
      d.announcements !== undefined ||
      d.offers !== undefined ||
      d.cards !== undefined,
    { message: "At least one homepage configuration section must be provided." }
  );

export async function GET() {
  try {
    const adminSession = await getAuthenticatedAdminSession();
    if (!adminSession) {
      return NextResponse.json(
        { success: false, error: "Unauthorized. Administrator privileges required." },
        { status: 403 }
      );
    }

    const config = await getHomepageConfig();
    return NextResponse.json(
      {
        success: true,
        config,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        },
      }
    );
  } catch (err) {
    console.error("[API Admin Homepage GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to fetch homepage configuration." },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const adminSession = await getAuthenticatedAdminSession();
    if (!adminSession) {
      return NextResponse.json(
        { success: false, error: "Unauthorized. Administrator privileges required." },
        { status: 403 }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = HomepageConfigSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          error: parsed.error.issues[0]?.message || "Invalid homepage configuration payload.",
          details: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`),
        },
        { status: 400 }
      );
    }

    const updatedConfig = await saveHomepageConfig(parsed.data as Partial<HomepageConfig>);

    return NextResponse.json(
      {
        success: true,
        message: "Homepage settings successfully saved to database.",
        config: updatedConfig,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  } catch (err) {
    console.error("[API Admin Homepage POST] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to save homepage configuration." },
      { status: 500 }
    );
  }
}
