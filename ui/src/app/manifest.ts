/**
 * Web App Manifest — Dynamic PWA manifest generated from branding config.
 *
 * Next.js automatically serves this at /manifest.webmanifest and links it
 * in the document head. The manifest is dynamic because branding (name,
 * accent color, icon) is user-configurable via the setup wizard and settings.
 */

import type { MetadataRoute } from "next";
import { getTranslations } from "next-intl/server";
import { boxName } from "@youeye/branding/page-title";
import { getBranding } from "@/lib/db/queries/branding";

// Read at every request: the household names its box long after the image is built.
export const dynamic = "force-dynamic";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  // A box nobody named: the app says what it is.
  let name = (await getTranslations("shell"))("home");
  let accentColor = "#13B38A"; // YouEye mint, from the logo kit, until the household picks its own
  let bgColor = "#0a0a0f";

  try {
    const branding = await getBranding();
    name = boxName(branding.site_name) || name;
    accentColor = branding.accent_color || "#13B38A";
    // Use icon background as the PWA background for visual consistency
    if (branding.icon_config?.background?.color) {
      bgColor = branding.icon_config.background.color;
    }
  } catch {
    // DB may not be ready (fresh deploy) — use defaults
  }

  return {
    name,
    short_name: name,
    description: "Your self-hosted personal dashboard",
    start_url: "/",
    display: "standalone",
    background_color: bgColor,
    theme_color: accentColor,
    orientation: "any",
    icons: [
      {
        src: "/api/v1/branding/icon?size=192",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/api/v1/branding/icon?size=512",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/api/v1/branding/icon?size=512&maskable=1",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
