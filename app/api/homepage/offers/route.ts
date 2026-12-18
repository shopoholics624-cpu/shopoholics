import { NextResponse } from "next/server";
import { getHomepageConfig } from "@/lib/homepage-store";
import { normalizeWordPressImageUrl } from "@/lib/utils";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const config = await getHomepageConfig();
    const activeOffers = (config.offers || [])
      .filter((o) => o.isEnabled !== false)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((o) => ({
        ...o,
        image: o.image ? normalizeWordPressImageUrl(o.image) : o.image,
      }));

    return NextResponse.json(
      {
        success: true,
        offers: activeOffers,
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
        },
      }
    );
  } catch (err) {
    console.error("[API Homepage Offers GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to fetch offers." },
      { status: 500 }
    );
  }
}
