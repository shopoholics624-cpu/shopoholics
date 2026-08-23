import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatPrice(price: number): string {
  if (isNaN(price) || price === null || price === undefined) return "₹0";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(price);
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
 * Normalizes WordPress media image URLs to ensure they point to the active WordPress host (https://wp.shopoholics.in).
 * Fixes legacy/stored URLs pointing to www.shopoholics.in/wp-content/... or shopoholics.in/wp-content/... or relative paths.
 */
export function normalizeWordPressImageUrl(url?: string | null): string {
  if (!url || typeof url !== "string") return "";
  let cleanUrl = url.trim();

  // If it's a relative path starting with /wp-content/
  if (cleanUrl.startsWith("/wp-content/")) {
    return `https://wp.shopoholics.in${cleanUrl}`;
  }

  // If it points to www.shopoholics.in/wp-content or shopoholics.in/wp-content
  cleanUrl = cleanUrl.replace(
    /^https?:\/\/(www\.)?shopoholics\.in\/wp-content\//i,
    "https://wp.shopoholics.in/wp-content/"
  );

  // Upgrade http to https for wp.shopoholics.in
  cleanUrl = cleanUrl.replace(/^http:\/\/wp\.shopoholics\.in\//i, "https://wp.shopoholics.in/");

  return cleanUrl;
}
