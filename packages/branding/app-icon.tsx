"use client";

/** @jsxRuntime automatic */

/**
 * An app's icon, the one component for it. An app's own picture is drawn bare at the full size: no plate, border,
 * shadow or clipping. A named outline icon, or none, is a white symbol on a filled tile in the app's colour. YouEye
 * and Drive are known by their id.
 *
 * It takes plain values, so a list that only knows an icon and an id can use it. Everything else (`data-*`, `ref`)
 * goes on the outer element, whose box is the icon's. Its styles (app-icon.css) come with each app's globals.css.
 */

import { createElement, useState, type ComponentPropsWithRef, type ComponentType, type CSSProperties } from "react";
import * as LucideIcons from "lucide-react";
import { Package } from "lucide-react";
import { APP_ICON_DEFAULT_SYMBOL, appIconFace, appIconFaceAfter, appTileColor, isDriveIcon, symbolExportName, YOUEYE_ICON_ID, type AppIconFace, type AppIconSource } from "./lib/app-icon";
import { DRIVE_ICON_DATA_URL } from "./lib/drive-icon";
import { YOUEYE_SYMBOL_DATA_URL } from "./youeye-symbol";

type SymbolComponent = ComponentType<{ strokeWidth?: number; "aria-hidden"?: boolean }>;

/** A Lucide icon by the name in a manifest ("cloud-sun", "Store"); a package for a name that is none. */
function symbolFor(name: string): SymbolComponent {
  const key = symbolExportName(name);
  // `Icon` is Lucide's base component, not an icon.
  const found = key === "Icon" ? undefined : (LucideIcons as unknown as Record<string, unknown>)[key];
  return found && (typeof found === "function" || (typeof found === "object" && "$$typeof" in found)) ? found as SymbolComponent : Package;
}

export interface AppIconProps extends AppIconSource, Omit<ComponentPropsWithRef<"span">, "children" | "id"> {
  /** Said to screen readers. Leave it out where the app's name stands beside the icon. */
  name?: string;
  /** The app's id: its tile colour, and YouEye's and Drive's own icons. */
  id?: string | null;
  /** The app's Market category, for the tile's colour. */
  category?: string | null;
  /** The side in px; without it the icon is as wide as its place. */
  size?: number;
  /** On the person's wallpaper: a soft shadow under the icon. */
  onWallpaper?: boolean;
}

export function AppIcon({ icon, iconDark, customIcon, name, id, category, size, onWallpaper = false, className = "", style, ...rest }: AppIconProps) {
  const face: AppIconFace = !customIcon && id === YOUEYE_ICON_ID ? { kind: "picture", light: YOUEYE_SYMBOL_DATA_URL, dark: null }
    : !customIcon && isDriveIcon(id) ? { kind: "picture", light: DRIVE_ICON_DATA_URL, dark: null }
      : appIconFace({ icon, iconDark, customIcon });
  const box: CSSProperties = size === undefined ? { ...style } : { width: size, height: size, ...style };
  return (
    <span {...rest} role={name ? "img" : undefined} aria-label={name || undefined} aria-hidden={name ? undefined : true}
      className={`ye-app-icon${onWallpaper ? " ye-app-icon-raised" : ""}${className ? ` ${className}` : ""}`} style={box}>
      {face.kind === "picture" ? <Picture key={`${face.light}\n${face.dark}`} face={face} id={id} category={category} />
        : face.kind === "emoji" ? <Emoji emoji={face.emoji} />
          : <Tile symbol={face.name} id={id} category={category} />}
    </span>
  );
}

function Picture({ face: given, id, category }: { face: AppIconFace; id?: string | null; category?: string | null }) {
  const [failed, setFailed] = useState<{ light?: boolean; dark?: boolean }>({});
  const face = appIconFaceAfter(given, failed);
  if (face.kind !== "picture") return <Tile symbol={APP_ICON_DEFAULT_SYMBOL} id={id} category={category} />;
  const pair = face.dark !== null && face.dark !== "tile";
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element -- an app's own picture, often a data URL */}
      <img src={face.light} alt="" draggable={false} decoding="async" onError={() => setFailed((was) => ({ ...was, light: true }))}
        className={`ye-app-icon-picture${face.dark === "tile" ? " ye-app-icon-on-tile" : pair ? " ye-app-icon-light" : ""}`} />
      {/* Lazy: in light mode it is not drawn, so it is not fetched either. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {pair && <img src={face.dark!} alt="" draggable={false} loading="lazy" decoding="async" onError={() => setFailed((was) => ({ ...was, dark: true }))} className="ye-app-icon-picture ye-app-icon-dark" />}
    </>
  );
}

function Tile({ symbol, id, category }: { symbol: string; id?: string | null; category?: string | null }) {
  return (
    <span className="ye-app-icon-tile" style={{ background: appTileColor(id, category) }}>
      {createElement(symbolFor(symbol), { "aria-hidden": true, strokeWidth: 2 })}
    </span>
  );
}

function Emoji({ emoji }: { emoji: string }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" className="ye-app-icon-emoji">
      <text x="50" y="54" textAnchor="middle" dominantBaseline="central" fontSize="80">{emoji}</text>
    </svg>
  );
}
