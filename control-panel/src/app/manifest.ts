/**
 * Web App Manifest — CP PWA
 *
 * Minimal PWA manifest for the Control Panel. Reads site name from
 * Spine config so the installed app matches the user's chosen branding.
 */

import type { MetadataRoute } from "next";
import { getTranslations } from "next-intl/server";
import { boxName } from "@youeye/branding/page-title";
import { getSiteConfig } from "@/lib/site-config";

// Read at every request: the household names its box long after the image is built.
export const dynamic = "force-dynamic";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  // A box nobody named: the app says what it is.
  const box = boxName((await getSiteConfig()).site_name);
  const settings = (await getTranslations("settings"))("title");

  return {
    name: box ? `${box} Control Panel` : settings,
    short_name: box ? `${box} Control` : settings,
    description: "Manage your self-hosted infrastructure",
    start_url: "/",
    display: "standalone",
    background_color: "#f9fafb",
    theme_color: "#13B38A", // YouEye mint, from the logo kit
    orientation: "any",
    icons: [
      {
        src: "/api/branding/favicon?size=192",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/api/branding/favicon?size=512",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/api/branding/favicon?size=512&maskable=1",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
