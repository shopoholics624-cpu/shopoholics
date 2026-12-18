import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedAdminSession } from "@/lib/auth";
import { normalizeWordPressImageUrl } from "@/lib/utils";

export const dynamic = "force-dynamic";

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

type AllowedImageMime = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

const ALLOWED_EXTENSION_TO_MIME: Record<string, AllowedImageMime> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Verifies actual image file signature (magic bytes) to prevent disguised SVG/HTML/JS/binary uploads.
 */
function detectImageMimeFromMagicBytes(buffer: Buffer): AllowedImageMime | null {
  if (!buffer || buffer.length < 12) {
    // GIFs can technically be short, though real GIFs are >= 14 bytes; check >= 6 for GIF87a/GIF89a
    if (buffer && buffer.length >= 6) {
      const gifSig = buffer.subarray(0, 6).toString("ascii");
      if (gifSig === "GIF87a" || gifSig === "GIF89a") {
        return "image/gif";
      }
    }
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }

  // GIF: GIF87a or GIF89a
  const gifSig = buffer.subarray(0, 6).toString("ascii");
  if (gifSig === "GIF87a" || gifSig === "GIF89a") {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  const riffSig = buffer.subarray(0, 4).toString("ascii");
  const webpSig = buffer.subarray(8, 12).toString("ascii");
  if (riffSig === "RIFF" && webpSig === "WEBP") {
    return "image/webp";
  }

  return null;
}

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

    const formData = await req.formData().catch(() => null);
    if (!formData) {
      return NextResponse.json(
        { success: false, error: "Invalid multipart upload request." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    const fileEntry = formData.get("file");
    const rawType = formData.get("type");

    if (!fileEntry || typeof fileEntry === "string" || typeof (fileEntry as File).arrayBuffer !== "function") {
      return NextResponse.json(
        { success: false, error: "No image file provided in upload request." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const file = fileEntry as File;
    const safeType =
      (typeof rawType === "string" ? rawType : "hero")
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 32) || "hero";

    // 1. Validate non-empty and max size (5 MB) BEFORE buffering
    if (typeof file.size !== "number" || file.size <= 0) {
      return NextResponse.json(
        { success: false, error: "Uploaded image file is empty." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { success: false, error: "File size exceeds the maximum allowed limit of 5 MB." },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Validate file extension against allowed raster image allowlist (blocks .svg, .html, .js, etc.)
    const originalName = (file.name || "").trim();
    const lastDotIndex = originalName.lastIndexOf(".");
    const ext = lastDotIndex > 0 ? originalName.slice(lastDotIndex).toLowerCase() : "";
    const expectedMime = ALLOWED_EXTENSION_TO_MIME[ext];

    if (!expectedMime) {
      return NextResponse.json(
        {
          success: false,
          error: "Unsupported file extension. Only JPEG, PNG, WebP, and GIF images are allowed.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 3. Validate declared MIME type matches expected MIME type for the file extension
    const declaredMime = (file.type || "").trim().toLowerCase();
    if (!declaredMime || declaredMime !== expectedMime) {
      return NextResponse.json(
        {
          success: false,
          error: "File MIME type is missing or does not match the file extension.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 4. Read bytes and verify actual magic-byte file signature
    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    if (buffer.length === 0) {
      return NextResponse.json(
        { success: false, error: "Uploaded image file is empty." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (buffer.length > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { success: false, error: "File size exceeds the maximum allowed limit of 5 MB." },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    const detectedMime = detectImageMimeFromMagicBytes(buffer);
    if (!detectedMime || detectedMime !== expectedMime) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid image file content or signature mismatch.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 5. Verify server-side WordPress media credentials AFTER validating input
    const creds = getWordPressAppCredentials();
    if (!creds.authHeader) {
      console.error("[API Admin Upload] WordPress media credentials are not configured.");
      return NextResponse.json(
        {
          success: false,
          error: "Media upload service is not configured on the server.",
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const rawBaseName = originalName.slice(0, lastDotIndex);
    const cleanBaseName = rawBaseName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "image";
    const uniqueFileName = `${safeType}_${Date.now()}_${cleanBaseName}${ext}`;

    // 6. Direct Upload to WordPress Media Library via WordPress REST API (/wp-json/wp/v2/media)
    const mediaEndpointUrl = `${creds.baseUrl}/wp-json/wp/v2/media`;

    const wpRes = await fetch(mediaEndpointUrl, {
      method: "POST",
      headers: {
        Authorization: creds.authHeader,
        "Content-Disposition": `attachment; filename="${uniqueFileName}"`,
        "Content-Type": detectedMime,
      },
      body: buffer,
    });

    const wpData = await wpRes.json().catch(() => null);

    if (!wpRes.ok || !wpData) {
      console.error("[WP Media Upload Error]: HTTP", wpRes.status, typeof wpData?.code === "string" ? wpData.code : "");
      return NextResponse.json(
        {
          success: false,
          error: "Failed to upload image to media library.",
        },
        { status: wpRes.status >= 400 && wpRes.status < 500 ? 400 : 502, headers: NO_STORE_HEADERS }
      );
    }

    const rawSourceUrl = wpData.source_url || wpData.guid?.rendered || wpData.link;
    if (!rawSourceUrl || typeof rawSourceUrl !== "string") {
      console.error("[WP Media Upload Error]: Missing source_url in WordPress media response.");
      return NextResponse.json(
        {
          success: false,
          error: "Media library did not return a valid image URL.",
        },
        { status: 502, headers: NO_STORE_HEADERS }
      );
    }

    const sourceUrl = normalizeWordPressImageUrl(rawSourceUrl);

    return NextResponse.json(
      {
        success: true,
        url: sourceUrl,
        mediaId: wpData.id,
        fileName: uniqueFileName,
        size: buffer.length,
        mimeType: detectedMime,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("[API Admin Upload POST] Error:", err instanceof Error ? err.message : "unknown");
    return NextResponse.json(
      { success: false, error: "An unexpected error occurred during image upload." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
