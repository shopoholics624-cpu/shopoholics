import { NextResponse } from "next/server";
import { getHomepageConfig } from "@/lib/homepage-store";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const config = await getHomepageConfig();
    const activeAnnouncements = (config.announcements || [])
      .filter((a) => a.isEnabled !== false)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    return NextResponse.json(
      {
        success: true,
        announcements: activeAnnouncements,
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
        },
      }
    );
  } catch (err) {
    console.error("[API Homepage Announcements GET] Error:", err instanceof Error ? err.message : "Unexpected error");
    return NextResponse.json(
      { success: false, error: "Failed to fetch announcements." },
      { status: 500 }
    );
  }
}
