import { useEffect, useId, useMemo, useState } from "react";
import type { Design, Theme, View } from "./lib/design";
import { supportsText, fontForText } from "./lib/coverage";
import { withOwnIds } from "./lib/drawn-title";
import { ensureFont } from "./lib/fonts";
import { renderSvg } from "./lib/render";
import { useBrandingTranslations } from "./locale";
export function Artwork({
  design,
  theme = "light",
  view = "title",
  background = false,
  compact = false,
  className = "",
  drawn,
}: {
  design: Design;
  theme?: Theme;
  view?: View;
  background?: boolean;
  compact?: boolean;
  className?: string;
  /** This very artwork, drawn by the server (`drawnTitle`): shown as it is, and no font is loaded. */
  drawn?: string;
}) {
  // Drawn from the fonts loaded so far (lib/fonts.ts), which the React Compiler can't see: it would keep the empty
  // drawing made before they were there.
  "use no memo";
  const t = useBrandingTranslations();
  const id = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [, refresh] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (drawn) return;
    let active = true;
    setError(false);
    Promise.all([
      ensureFont(design.font),
      ensureFont("spacegrotesk"),
      ensureFont("oswald"),
      ...(design.icon.mode === "monogram"
        ? [
            fontForText(
              design.font,
              design.icon.letters || Array.from(design.name)[0],
            ),
          ]
            .filter((id): id is string => !!id)
            .map(ensureFont)
        : []),
    ])
      .then(() => active && refresh((n) => n + 1))
      .catch(() => active && setError(true));
    return () => {
      active = false;
    };
  }, [design.font, design.icon.mode, design.icon.letters, design.name, !drawn]);
  const markup = useMemo(() => drawn && withOwnIds(drawn, id), [drawn, id]);
  if (markup) return <div className={`artwork ${className}`}><div dangerouslySetInnerHTML={{ __html: markup }} /></div>;
  return (
    <div className={`artwork ${className}`} aria-busy={error || undefined}>
      {view !== "icon" &&
      !supportsText(
        design.font,
        design.uppercase ? design.name.toUpperCase() : design.name,
      ) ? (
        <span className="font-error">
          {t("artwork.titleFontError")}
        </span>
      ) : null}
      {view !== "title" &&
      design.icon.mode === "monogram" &&
      !fontForText(
        design.font,
        design.icon.letters || Array.from(design.name)[0],
      ) ? (
        <span className="font-error">{t("artwork.initialsFontError")}</span>
      ) : null}
      {error ? (
        <span className="font-error">
          {t("artwork.loadError")}
        </span>
      ) : null}
      <div
        dangerouslySetInnerHTML={{
          __html:
            renderSvg(design, theme, view, id, background, compact, {
              label: t(view === "icon" ? "artwork.iconLabel" : "artwork.identityLabel", { name: design.name }),
              title: t("artwork.documentTitle", { name: design.name }),
            })
        }}
      />
    </div>
  );
}
