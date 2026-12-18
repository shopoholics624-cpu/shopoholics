import { NextResponse } from "next/server";
import { getHomepageConfig } from "@/lib/homepage-store";
import { normalizeWordPressImageUrl } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

export async function GET() {
  try {
    const config = await getHomepageConfig();
    const activeSlides = (config.heroSlides || [])
      .filter((s) => s.isEnabled !== false)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((s) => ({
        ...s,
        desktopImage: normalizeWordPressImageUrl(s.desktopImage),
        mobileImage: s.mobileImage
          ? normalizeWordPressImageUrl(s.mobileImage)
          : normalizeWordPressImageUrl(s.desktopImage),
      }));

    return NextResponse.json(
      {
        success: true,
        slides: activeSlides,
        updatedAt: config.updatedAt,
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
        },
      }
    );
  } catch (err) {
    console.error("[API Homepage Hero GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to fetch hero slides." },
      { status: 500 }
    );
  }
}
