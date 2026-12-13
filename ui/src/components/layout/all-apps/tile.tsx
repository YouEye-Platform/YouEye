"use client";

/**
 * One place in All apps: an app or a folder, its name, a small dot while it is new, a pin when it is in the
 * drawer, and More (shown on hover and focus). The list item is what moves (FLIP); the icon inside it wiggles in
 * arrange mode, shrinks when a folder forms under a dragged app, and grows when a folder is about to take one.
 */

import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from "react";
import { Ellipsis, Pin } from "lucide-react";
import { FILL_2, FLOAT_SHADOW, FOCUS, MATERIAL } from "./styles";

export type TileZone = "grid" | "folder" | "search";
export type TileTarget = "merge" | "into" | null;

export interface TileProps {
  entryKey: string;
  zone: TileZone;
  name: string;
  plate: ReactNode;
  size: number;
  label: string;
  moreLabel: string;
  pinnedLabel: string;
  newLabel: string;
  isNew?: boolean;
  pinned?: boolean;
  dim?: boolean;
  stateLine?: string;
  placeholder?: boolean;
  target?: TileTarget;
  wiggle?: boolean;
  grabbed?: boolean;
  tabbable: boolean;
  showMore: boolean;
  phone?: boolean;
  onPointerDown?: (event: PointerEvent<HTMLLIElement>, key: string, zone: TileZone) => void;
  onActivate: (key: string, zone: TileZone, event: MouseEvent<HTMLButtonElement>) => void;
  onMore: (key: string, zone: TileZone, anchor: HTMLElement, at?: { x: number; y: number }) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, key: string, zone: TileZone) => void;
  onFocus: (key: string) => void;
}

/** A small stable stagger, so the icons do not wiggle in step. */
function wiggleDelay(key: string): string {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return `-${(hash % 9) * 0.035}s`;
}

export function Tile(props: TileProps) {
  const {
    entryKey, zone, name, plate, size, label, moreLabel, pinnedLabel, newLabel, isNew, pinned, dim, stateLine,
    placeholder, target, wiggle, grabbed, tabbable, showMore, phone,
  } = props;
  const style: CSSProperties | undefined = placeholder ? { visibility: "hidden" } : undefined;
  return (
    <li
      data-flip-key={entryKey}
      data-key={entryKey}
      data-zone={zone}
      data-placeholder={placeholder ? "" : undefined}
      data-target={target ?? undefined}
      className="group relative flex min-w-0 select-none flex-col items-center px-0.5 pb-1.5 pt-2 [-webkit-touch-callout:none] [touch-action:pan-y]"
      style={style}
      onPointerDown={props.onPointerDown ? (event) => props.onPointerDown?.(event, entryKey, zone) : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        if ((event.nativeEvent as { pointerType?: string }).pointerType === "touch") return; // a hold opens it
        const keyboard = event.clientX === 0 && event.clientY === 0;
        props.onMore(entryKey, zone, event.currentTarget, keyboard ? undefined : { x: event.clientX, y: event.clientY });
      }}
    >
      <button
        type="button"
        data-tile-button=""
        tabIndex={tabbable ? 0 : -1}
        aria-label={label}
        aria-pressed={grabbed ? true : undefined}
        className={`flex w-full flex-col items-center gap-[7px] rounded-2xl text-foreground [-webkit-tap-highlight-color:transparent] ${FOCUS}`}
        onClick={(event) => props.onActivate(entryKey, zone, event)}
        onKeyDown={(event) => props.onKeyDown(event, entryKey, zone)}
        onFocus={() => props.onFocus(entryKey)}
      >
        <span className={`relative grid flex-none place-items-center ${wiggle ? "ye-jiggle" : ""}`} style={{ width: size, height: size, animationDelay: wiggle ? wiggleDelay(entryKey) : undefined }}>
          <span
            data-well=""
            aria-hidden="true"
            className={`absolute -inset-[20%] rounded-[28%] opacity-0 [transform:scale(.7)] group-data-[target=merge]:opacity-100 group-data-[target=merge]:[transform:none] ${FILL_2}`}
          />
          <span
            data-plate-wrap=""
            className={`relative grid place-items-center rounded-[23%] group-data-[target=into]:[transform:scale(1.12)] group-data-[target=merge]:[transform:scale(.78)] ${grabbed ? "outline-[3px] outline-offset-4 outline-ring [outline-style:solid]" : ""} ${dim ? "opacity-50 grayscale" : ""}`}
          >
            {plate}
          </span>
        </span>
        <span className={`line-clamp-2 max-w-full text-center leading-[1.25] [overflow-wrap:anywhere] ${phone ? "text-[12px]" : "text-[12.5px]"}`}>
          {isNew && <span aria-hidden="true" title={newLabel} className="mr-[5px] inline-block h-[7px] w-[7px] rounded-full bg-primary align-[1px]" />}
          {name}
          {pinned && <Pin aria-hidden="true" aria-label={pinnedLabel} className="ml-[3px] inline h-[11px] w-[11px] align-[-1px] text-muted-foreground" />}
        </span>
        {stateLine && <span className="-mt-[3px] text-[11px] leading-[1.2] text-muted-foreground">{stateLine}</span>}
      </button>
      {showMore && !placeholder && (
        <button
          type="button"
          data-more=""
          tabIndex={tabbable ? 0 : -1}
          aria-label={moreLabel}
          aria-haspopup="menu"
          title={moreLabel}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); props.onMore(entryKey, zone, event.currentTarget); }}
          className={`absolute top-0.5 hidden h-6 w-6 place-items-center rounded-full text-foreground group-focus-within:grid [@media(hover:hover)]:group-hover:grid ${MATERIAL} ${FLOAT_SHADOW} ${FOCUS}`}
          style={{ left: `calc(50% + ${size / 2 - 16}px)` }}
        >
          <Ellipsis className="h-[15px] w-[15px]" />
        </button>
      )}
    </li>
  );
}
