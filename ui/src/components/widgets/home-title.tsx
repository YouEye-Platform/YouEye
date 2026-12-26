"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { HeaderBranding } from "@/components/layout/header-brand";

const HomeTitleContext = createContext<HeaderBranding | null>(null);

/** The server's title as the home was made, for the title widget: there at once, before the header's config is read. */
export function HomeTitleProvider({ title, children }: { title: HeaderBranding; children: ReactNode }) {
  return <HomeTitleContext.Provider value={title}>{children}</HomeTitleContext.Provider>;
}

export const useHomeTitle = () => useContext(HomeTitleContext);
