import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedAdminSession } from "@/lib/auth";
import { parseStrictNumericId } from "@/lib/woocommerce";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function getWordPressAppCredentials() {
  const url = (process.env.WOOCOMMERCE_URL || "https://wp.shopoholics.in").replace(/\/+$/, "");

  const username =
    process.env.WORDPRESS_USERNAME ||
    process.env.WP_USERNAME ||
    process.env.WP_ADMIN_USER;

  const appPassword =
    process.env.WORDPRESS_APPLICATION_PASSWORD ||
    process.env.WP_APPLICATION_PASSWORD ||
    process.env.WORDPRESS_APP_PASSWORD;

  if (!username || !appPassword) {
    return {
      baseUrl: url,
      authHeader: null,
    };
  }

  const cleanAppPass = appPassword.trim();
  const cleanUsername = username.trim();
  const authHeader = `Basic ${Buffer.from(`${cleanUsername}:${cleanAppPass}`).toString("base64")}`;

  return {
    baseUrl: url,
    authHeader,
  };
}

export async function POST(req: NextRequest) {
  try {
    const adminSession = await getAuthenticatedAdminSession();
    if (!adminSession) {
      return NextResponse.json(
        { success: false, error: "Unauthorized. Administrator privileges required." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { success: false, error: "Invalid media deletion request." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { mediaId, oldUrl } = body;

    const creds = getWordPressAppCredentials();
    if (!creds.authHeader) {
      console.error("[WP Media Delete] WordPress media credentials are not configured.");
      return NextResponse.json(
        { success: false, error: "Media deletion service is not configured on the server." },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const safeProvidedMediaId = parseStrictNumericId(mediaId);
    let targetId = safeProvidedMediaId ? Number(safeProvidedMediaId) : 0;

    // 1. If mediaId is not provided, resolve it from the WordPress REST API using oldUrl
    if (targetId <= 0 && oldUrl && typeof oldUrl === "string" && oldUrl.includes("/wp-content/uploads/")) {
      try {
        const parsedOldUrl = oldUrl.startsWith("/")
          ? new URL(oldUrl, creds.baseUrl)
          : new URL(oldUrl);
        const pathSegments = parsedOldUrl.pathname.split("/");
        const rawFileName = pathSegments[pathSegments.length - 1] || "";
        const lastDotIdx = rawFileName.lastIndexOf(".");
        const baseNameWithoutExt = lastDotIdx !== -1 ? rawFileName.slice(0, lastDotIdx) : rawFileName;

        if (baseNameWithoutExt) {
          const searchUrl = `${creds.baseUrl}/wp-json/wp/v2/media?search=${encodeURIComponent(baseNameWithoutExt)}&per_page=20`;
          const searchRes = await fetch(searchUrl, {
            headers: { Authorization: creds.authHeader },
            cache: "no-store",
            signal: AbortSignal.timeout(10000),
          });

          if (searchRes.ok) {
            const items = await searchRes.json().catch(() => null);
            if (Array.isArray(items) && items.length > 0) {
              const resolvedItem = items.find((item: any) => {
                const itemSource = item.source_url || item.guid?.rendered || "";
                const itemFile = item.media_details?.file || "";
                return (
                  itemSource === oldUrl ||
                  itemSource.endsWith(rawFileName) ||
                  itemFile.endsWith(rawFileName) ||
                  (item.slug && baseNameWithoutExt.includes(item.slug))
                );
              });

              const resolvedId = parseStrictNumericId(resolvedItem?.id);
              if (resolvedId) {
                targetId = Number(resolvedId);
              }
            }
          } else {
            console.warn("[WP Media Delete] Media lookup HTTP status:", searchRes.status);
          }
        }
      } catch (searchErr) {
        console.error(
          "[WP Media Delete] Failed to resolve attachment ID:",
          searchErr instanceof Error ? searchErr.message : "Unexpected error"
        );
      }
    }

    if (!targetId || targetId <= 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Unable to resolve media attachment ID.",
          skipped: true,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Perform verified deletion on WordPress REST API
    const deleteUrl = `${creds.baseUrl}/wp-json/wp/v2/media/${targetId}?force=true`;
    const deleteRes = await fetch(deleteUrl, {
      method: "DELETE",
      headers: {
        Authorization: creds.authHeader,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });

    const wpData = await deleteRes.json().catch(() => null);

    if (!deleteRes.ok) {
      console.error(
        `[WP Media Delete Error] Attachment ${targetId} HTTP ${deleteRes.status}`,
        typeof wpData?.code === "string" ? wpData.code : ""
      );
      return NextResponse.json(
        {
          success: false,
          error: "Failed to delete media attachment from media library.",
        },
        {
          status: deleteRes.status >= 400 && deleteRes.status < 500 ? 400 : 502,
          headers: NO_STORE_HEADERS,
        }
      );
    }

    console.log(`[WP Media Delete Success] Attachment ${targetId} deleted.`);

    return NextResponse.json(
      {
        success: true,
        message: `Attachment ${targetId} permanently deleted from WordPress Media Library.`,
        deletedMediaId: targetId,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error(
      "[API Admin Media Delete Error]:",
      err instanceof Error ? err.message : "Unexpected error"
    );
    return NextResponse.json(
      { success: false, error: "An unexpected error occurred during media deletion." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
