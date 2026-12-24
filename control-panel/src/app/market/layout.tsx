import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { MarketShell } from "@/components/control-surface/market-shell";
import { pageTitle } from "@/lib/page-title";

export async function generateMetadata(): Promise<Metadata> {
  return pageTitle((await getTranslations("sidebar"))("market"));
}

export default function MarketLayout({ children }: { children: React.ReactNode }) {
  return <MarketShell>{children}</MarketShell>;
}
