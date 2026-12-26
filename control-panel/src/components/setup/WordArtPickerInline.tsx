"use client";

import { designSchema } from "@youeye/branding";
import { TitleStudio, initialDesign } from "@youeye/branding/studio";
import type { ComponentProps } from "react";
import type { SiteNameStyle } from "@/lib/wordart-presets";

/** Compatibility entrypoint: every old picker now opens the canonical studio. */
export default function WordArtPickerInline({ siteName, style, setStyle, subject }: {
  siteName: string; style: SiteNameStyle; setStyle: (style: SiteNameStyle) => void;
  subject?: ComponentProps<typeof TitleStudio>["subject"];
}) {
  // As the studio itself reads a design: a saved one comes back with its keys in another order, or without the newer ones.
  const design = designSchema.safeParse(style.mytitle).data ?? initialDesign(siteName);
  return <TitleStudio subject={subject} design={design} onChange={(mytitle) => setStyle({ ...style, mytitle })} />;
}
