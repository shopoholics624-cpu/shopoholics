export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextRequest, NextResponse } from "next/server";
import { getWooProductVariations, parseStrictNumericId } from "@/lib/woocommerce";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const resolvedParams = await params;
    const safeProductId = parseStrictNumericId(resolvedParams?.id);

    if (!safeProductId) {
      return NextResponse.json(
        {
          success: false,
          message: "Invalid product ID. Must be a positive integer.",
          variations: [],
        },
        { status: 400 }
      );
    }

    const variations = await getWooProductVariations(safeProductId);

    return NextResponse.json(
      {
        success: true,
        variations,
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
        },
      }
    );
  } catch (error) {
    console.error("[API Variations] Internal Error:", error instanceof Error ? error.message : error);
    return NextResponse.json(
      {
        success: false,
        message: "An internal server error occurred while retrieving product variations.",
        variations: [],
      },
      { status: 500 }
    );
  }
}
