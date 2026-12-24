/**
 * Centralized WooCommerce Attribute & Colour Normalization Utilities for Shop-O-Holics
 */

import { ProductVariant } from "@/types/product";

/**
 * Detects if an attribute name or slug represents a colour/color-related attribute.
 * e.g. "Colour", "Color", "pa_colour", "pa_color", "attribute_pa_colour", "attribute_pa_color", "finish", "shade", "hue"
 */
export function isColourAttribute(rawName: string): boolean {
  if (!rawName || typeof rawName !== "string") return false;
  const clean = rawName.replace(/^attribute_/, "").replace(/^pa_/, "").trim().toLowerCase();
  return (
    clean === "color" ||
    clean === "colour" ||
    clean.includes("color") ||
    clean.includes("colour") ||
    clean.includes("finish") ||
    clean.includes("shade") ||
    clean.includes("hue")
  );
}

/**
 * Canonicalizes raw attribute names/slugs into human-readable labels.
 * e.g. "pa_color" -> "Colour", "attribute_pa_storage" -> "Storage", "pa_ram" -> "RAM"
 */
export function formatVariationAttributeLabel(rawName: string, value?: string): string {
  if (!rawName || typeof rawName !== "string") return "Option";
  const clean = rawName.replace(/^attribute_/, "").replace(/^pa_/, "").trim();
  const lower = clean.toLowerCase();

  if (isColourAttribute(clean)) {
    return "Colour";
  }
  if (lower.includes("storage") || lower.includes("capacity")) {
    return "Storage";
  }
  if (lower.includes("ram") || lower.includes("memory")) {
    return "RAM";
  }
  if (lower.includes("size")) {
    return value && /^\d+(gb|tb|mb)$/i.test(value.trim()) ? "Storage" : "Size";
  }
  if (lower.includes("material")) {
    return "Material";
  }
  if (lower.includes("edition") || lower.includes("model")) {
    return "Edition";
  }

  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/**
 * Formats raw WooCommerce attribute option values or slugs into human-readable strings.
 * e.g. "deep-blue" -> "Deep Blue", "1tb" -> "1TB", "256gb" -> "256GB", "space-black" -> "Space Black"
 */
export function formatAttributeValue(val: string): string {
  if (!val || typeof val !== "string") return "";
  const trimmed = val.trim();

  // Storage / Capacity format: 256gb -> 256GB, 1tb -> 1TB
  if (/^\d+(gb|tb|mb)$/i.test(trimmed)) {
    const num = trimmed.match(/\d+/)?.[0] || "";
    const unit = trimmed.match(/[a-zA-Z]+/)?.[0]?.toUpperCase() || "";
    return `${num}${unit}`;
  }

  // Slug conversion: deep-blue -> Deep Blue, space-black -> Space Black, cosmic-orange -> Cosmic Orange
  return trimmed
    .split(/[-_]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

/**
 * Normalizes raw/selected attributes into canonical display entries.
 * Returns an array of clean { label, value, key } objects.
 */
export function getFormattedItemAttributes(
  selectedAttributes?: Record<string, string>,
  selectedVariant?: ProductVariant
): { label: string; value: string; rawKey: string }[] {
  const result: { label: string; value: string; rawKey: string }[] = [];
  const seenLabels = new Set<string>();

  // 1. Process explicit selectedAttributes map if available
  if (selectedAttributes && Object.keys(selectedAttributes).length > 0) {
    Object.entries(selectedAttributes).forEach(([key, val]) => {
      if (!val || typeof val !== "string" || !val.trim()) return;

      const label = formatVariationAttributeLabel(key, val);
      const lowerLabel = label.toLowerCase();

      if (!seenLabels.has(lowerLabel)) {
        const formattedVal = formatAttributeValue(val);
        if (formattedVal) {
          seenLabels.add(lowerLabel);
          result.push({ label, value: formattedVal, rawKey: key });
        }
      }
    });
  }

  // 2. Supplemental check from selectedVariant properties if any standard attribute is missing
  if (selectedVariant) {
    // Check for Colour
    if (!seenLabels.has("colour")) {
      const colorVal = selectedVariant.colorName;
      if (
        colorVal &&
        colorVal.trim() &&
        colorVal.toLowerCase() !== "standard" &&
        !/^\d+(gb|tb|mb)$/i.test(colorVal.trim())
      ) {
        const formattedVal = formatAttributeValue(colorVal);
        if (formattedVal) {
          seenLabels.add("colour");
          result.push({ label: "Colour", value: formattedVal, rawKey: "Colour" });
        }
      }
    }

    // Check for Storage
    if (!seenLabels.has("storage")) {
      const storageVal = selectedVariant.storage;
      if (storageVal && storageVal.trim()) {
        const formattedVal = formatAttributeValue(storageVal);
        if (formattedVal) {
          seenLabels.add("storage");
          result.push({ label: "Storage", value: formattedVal, rawKey: "Storage" });
        }
      }
    }

    // Fallback: parse from selectedVariant.name (e.g. "Deep Crimson / 512GB")
    if (result.length === 0 && selectedVariant.name && selectedVariant.name.toLowerCase() !== "standard edition") {
      const parts = selectedVariant.name.split("/").map((p) => p.trim());
      parts.forEach((part) => {
        if (!part || part.toLowerCase() === "standard") return;

        if (/^\d+(gb|tb|mb)$/i.test(part)) {
          if (!seenLabels.has("storage")) {
            seenLabels.add("storage");
            result.push({ label: "Storage", value: formatAttributeValue(part), rawKey: "Storage" });
          }
        } else if (/^\d+gb\s+ram$/i.test(part)) {
          if (!seenLabels.has("ram")) {
            seenLabels.add("ram");
            result.push({ label: "RAM", value: formatAttributeValue(part), rawKey: "RAM" });
          }
        } else {
          if (!seenLabels.has("colour")) {
            seenLabels.add("colour");
            result.push({ label: "Colour", value: formatAttributeValue(part), rawKey: "Colour" });
          }
        }
      });
    }
  }

  return result;
}

/**
 * Returns a CSS hex color code for visual swatches based on color name,
 * prioritizing authoritative global WooCommerce swatch colors when available.
 */
export function getColorHex(colorName: string, swatchMap?: Record<string, string>): string {
  if (!colorName) return "#8B0000";
  const trimmed = colorName.trim();
  const lower = trimmed.toLowerCase();
  const slug = lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

  if (swatchMap) {
    const direct =
      swatchMap[trimmed] ||
      swatchMap[lower] ||
      swatchMap[slug] ||
      Object.entries(swatchMap).find(([k]) => k.toLowerCase() === lower)?.[1];
    if (direct && /^#[0-9a-f]{3,8}$/i.test(direct.trim())) {
      return direct.trim();
    }
  }

  // Exact / multi-word Apple & flagship color matches first
  if (lower.includes("black titanium") || lower.includes("space black") || lower.includes("space gray")) return "#27272A";
  if (lower.includes("white titanium") || lower.includes("cloud white") || lower.includes("starlight")) return "#F3F4F6";
  if (lower.includes("desert titanium")) return "#C2A68C";
  if (lower.includes("natural titanium")) return "#B5B2AA";
  if (lower.includes("cosmic orange")) return "#EA580C";
  if (lower.includes("deep blue")) return "#1E3A8A";
  if (lower.includes("sky blue") || lower.includes("mist blue") || lower.includes("marsmallow blue")) return "#93C5FD";
  if (lower.includes("forest blue")) return "#1D4ED8";
  if (lower.includes("light gold")) return "#F3E5AB";
  if (lower.includes("sage green") || lower === "sage") return "#A7C4A0";
  if (lower.includes("olive green")) return "#556B2F";
  if (lower.includes("forest green") || lower.includes("alpine") || lower.includes("emerald")) return "#065F46";
  if (lower.includes("hot pink")) return "#EC4899";

  // Global & standard color fallbacks
  if (lower === "black" || lower.includes("midnight") || lower.includes("dark")) return "#000000";
  if (lower.includes("silver")) return "#C8C8C8";
  if (lower.includes("white")) return "#F8FAFC";
  if (lower.includes("titanium") || lower.includes("gray") || lower.includes("grey") || lower.includes("slate")) return "#6B7280";
  if (lower.includes("burgundy")) return "#702C3A";
  if (lower.includes("glacier")) return "#A9C4D2";
  if (lower.includes("teal")) return "#B0D4D2";
  if (lower.includes("ultramarine")) return "#9AADF6";
  if (lower.includes("pink") || lower.includes("rose")) return "#F2ADDA";
  if (lower.includes("yellow")) return "#FEF08A";
  if (lower.includes("lavender") || lower.includes("purple") || lower.includes("violet")) return "#D8B4FE";
  if (lower.includes("crimson") || lower.includes("red")) return "#8B0000";
  if (lower.includes("gold") || lower.includes("amber")) return "#D4AF37";
  if (lower.includes("blue") || lower.includes("navy") || lower.includes("pacific") || lower.includes("sierra")) return "#93C5FD";
  if (lower.includes("green")) return "#86EFAC";
  if (lower.includes("orange") || lower.includes("coral")) return "#EA580C";

  return "#8B0000";
}
