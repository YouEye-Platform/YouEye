import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Artwork } from "../components";
import type { Design, Theme } from "../lib/design";
import type { Kind, Locks } from "./data";
import { useBrandingTranslations } from "../locale";
import { renameDesign } from "./icon-options";

// This is default document content, not an interface label.
const untitledArtworkName = "Untitled";
export type CreativeProps = {
  d: Design;
  theme: Theme;
  kind: Kind;
  onChange: (d: Design) => void;
  onTheme?: () => void;
  onNext?: () => void;
  titleLocks?: Locks;
  onTitleLocks?: (locks: Locks) => void;
  /** Whose title this is: the setup wizard's server (default), the server from Settings, your own, or an app's or a greeting. */
  subject?: TitleSubject;
};
export type TitleSubject = "setup" | "server" | "you" | "app" | "greeting";
export function Art({
  d,
  theme,
  kind,
  className = "",
  children,
}: {
  d: Design;
  theme: Theme;
  kind: Kind;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div
      className={`w-art w-art-${kind} ${className}`}
      style={{ "--art-surface": d[theme].surface } as CSSProperties}
    >
      <Artwork
        design={d}
        theme={theme}
        view={kind}
        compact={kind === "title"}
      />
      {children}
    </div>
  );
}
export function NameField({
  d,
  onChange,
  label,
}: Pick<CreativeProps, "d" | "onChange"> & { label?: string }) {
  const t = useBrandingTranslations();
  const [value, setValue] = useState(d.name);
  useEffect(() => setValue(d.name), [d.name]);
  return (
    <label className="w-name">
      <span>{label ?? t("name.defaultLabel")}</span>
      <input
        aria-label={t("name.title")}
        value={value}
        maxLength={64}
        onChange={(e) => {
          setValue(e.target.value);
          if (e.target.value.trim()) onChange(renameDesign(d, e.target.value));
        }}
        onBlur={() => {
          const name = value.trim() || untitledArtworkName;
          setValue(name);
          onChange(renameDesign(d, name));
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </label>
  );
}
