import { NextResponse } from "next/server";
import { getHomepageConfig } from "@/lib/homepage-store";
import { normalizeWordPressImageUrl } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

export async function GET() {
  try {
    const config = await getHomepageConfig();
    const cards = (config.cards || [])
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((c) => ({
        ...c,
        image: normalizeWordPressImageUrl(c.image),
      }));

    return NextResponse.json(
      {
        success: true,
        cards,
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
        },
      }
    );
  } catch (err) {
    console.error("[API Homepage Cards GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to fetch homepage cards." },
      { status: 500 }
    );
  }
}
