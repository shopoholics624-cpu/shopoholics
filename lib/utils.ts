import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatPrice(price: number): string {
  if (isNaN(price) || price === null || price === undefined) return "₹0";
  const roundedPaise = Math.round(price * 100);
  const hasFraction = roundedPaise % 100 !== 0;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  }).format(roundedPaise / 100);
}

export function decodeHtmlEntities(str: string): string {
  if (!str || typeof str !== "string") return "";
  return str
    .replace(/&amp;/g, "&")
    .replace(/&#038;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#8220;/g, '"')
    .replace(/&#8221;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#8217;/g, "'")
    .replace(/&#8216;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#8211;/g, "-")
    .replace(/&#8212;/g, "—")
    .replace(/&nbsp;/g, " ")
}

/**
 * Normalizes WordPress media image URLs to ensure they point directly to the active WordPress host (https://wp.shopoholics.in).
 * Handles:
 * 1. Jetpack / WordPress.com Photon CDN URLs (e.g. i0.wp.com, i1.wp.com, i2.wp.com) -> direct https://wp.shopoholics.in/...
 * 2. Strips Photon/Jetpack resizing and query parameters (fit=..., ssl=1, resize=..., w=..., h=...)
 * 3. Normalizes legacy frontend domain URLs (www.shopoholics.in/wp-content/... -> wp.shopoholics.in/wp-content/...)
 * 4. Normalizes relative /wp-content/... paths.
 * 5. Upgrades http:// to https:// for wp.shopoholics.in.
 */
export function normalizeWordPressImageUrl(url?: string | null): string {
  if (!url || typeof url !== "string") return "";
  let cleanUrl = url.trim();

  // 1. Handle Jetpack / Photon CDN URLs (i0.wp.com, i1.wp.com, i2.wp.com, i3.wp.com, etc.)
  const photonMatch = cleanUrl.match(
    /^https?:\/\/i[0-9]*\.wp\.com\/(?:https?:\/\/)?(?:(?:www\.)?shopoholics\.in|wp\.shopoholics\.in)\/wp-content\/(.+)$/i
  );
  if (photonMatch && photonMatch[1]) {
    const rawPath = photonMatch[1].split("?")[0];
    return `https://wp.shopoholics.in/wp-content/${rawPath}`;
  }

  // Handle generic i*.wp.com wrapping of WordPress uploads
  if (/^https?:\/\/i[0-9]*\.wp\.com\//i.test(cleanUrl)) {
    const wpContentIndex = cleanUrl.indexOf("/wp-content/");
    if (wpContentIndex !== -1) {
      const subPath = cleanUrl.slice(wpContentIndex + "/wp-content/".length).split("?")[0];
      return `https://wp.shopoholics.in/wp-content/${subPath}`;
    }
  }

  // 2. Relative paths starting with /wp-content/
  if (cleanUrl.startsWith("/wp-content/")) {
    const rawPath = cleanUrl.split("?")[0];
    return `https://wp.shopoholics.in${rawPath}`;
  }

  // 3. URLs pointing to www.shopoholics.in/wp-content or shopoholics.in/wp-content
  cleanUrl = cleanUrl.replace(
    /^https?:\/\/(www\.)?shopoholics\.in\/wp-content\//i,
    "https://wp.shopoholics.in/wp-content/"
  );

  // 4. Upgrade http to https for wp.shopoholics.in
  cleanUrl = cleanUrl.replace(/^http:\/\/wp\.shopoholics\.in\//i, "https://wp.shopoholics.in/");

  // 5. Clean Photon / Jetpack query params from canonical wp.shopoholics.in media URLs
  if (cleanUrl.startsWith("https://wp.shopoholics.in/wp-content/")) {
    cleanUrl = cleanUrl.split("?")[0];
  }

  return cleanUrl;
}
