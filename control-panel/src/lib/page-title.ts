import type { Metadata } from "next";
import { boxName } from "@youeye/branding/page-title";
import { getSiteConfig } from "@/lib/site-config";

/**
 * A page's title: the box's own name, or `page` ("Settings", "Market"; setup's screens say the product's name) on a
 * box nobody named.
 */
export async function pageTitle(page: string): Promise<Pick<Metadata, "title" | "appleWebApp">> {
  const title = boxName((await getSiteConfig()).site_name) || page;
  return { title, appleWebApp: { capable: true, statusBarStyle: "default", title } };
}
