"use client";

/**
 * The drawer's pieces: an app or folder tile (to open, or to arrange in Edit), the Add app tile, and a row with Pin
 * (search results and suggestions). Each tile and row carries `data-flip-key` (`app:<id>` or `folder:<id>`), so an app
 * moves from its row into the grid when it is pinned, and tiles make room when the order changes.
 */

import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Minus, Pin, Plus } from "lucide-react";
import { appState } from "../app-state";
import { DrawerIcon, FolderIcon } from "./icons";
import { wiggleDelay, type DrawerApp, type DrawerFolder } from "./model";

const HIT = "flex w-full flex-col items-center gap-[7px] rounded-2xl outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const ICON_MOTION = "transition-transform duration-300 ease-[cubic-bezier(.3,1.35,.5,1)] motion-reduce:transition-none";

/** The wrapper that wiggles in Edit (the tile itself carries no transform: FLIP moves it). */
function IconWell({ id, size, wiggle, children }: { id: string; size: number; wiggle: boolean; children: ReactNode }) {
  return (
    <span
      className="relative grid shrink-0 place-items-center"
      data-drawer-wiggle={wiggle ? "" : undefined}
      style={{ width: size, height: size, animationDelay: wiggle ? wiggleDelay(id) : undefined }}
    >
      {children}
    </span>
  );
}

function Name({ text, isNew, sheet }: { text: string; isNew?: boolean; sheet: boolean }) {
  const t = useTranslations("appDrawer");
  return (
    <span className={`line-clamp-2 max-w-full text-center leading-tight [overflow-wrap:anywhere] ${sheet ? "text-[12.5px]" : "text-[12px]"}`}>
      {isNew && <span className="mr-[5px] inline-block size-[7px] rounded-full bg-primary align-[1px]" role="img" aria-label={t("newApp")} />}
      {text}
    </span>
  );
}

export interface TileProps {
  itemKey: string;
  size: number;
  sheet: boolean;
  editing: boolean;
  /** Being dragged: its place stays, empty. */
  placeholder: boolean;
  wiggle: boolean;
  /** The Edit hint, read with each tile in Edit. */
  hintId: string;
  onPointerDown: (event: ReactPointerEvent, key: string) => void;
  onMoveKey: (event: ReactKeyboardEvent, key: string) => void;
  onTakeOut: (key: string) => void;
}

function TileFrame({ itemKey, editing, placeholder, children, minus }: { itemKey: string; editing: boolean; placeholder: boolean; children: ReactNode; minus: ReactNode }) {
  return (
    <div
      data-drawer-item=""
      data-flip-key={itemKey}
      className={`relative flex min-w-0 select-none flex-col items-center rounded-2xl px-0.5 pb-1.5 pt-2 [-webkit-touch-callout:none]${placeholder ? " invisible" : ""}`}
      style={editing ? { touchAction: "pan-y" } : undefined}
    >
      {children}
      {editing && minus}
    </div>
  );
}

function MinusButton({ label, size, sheet, onClick }: { label: string; size: number; sheet: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-drawer-minus=""
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onClick}
      className={`absolute top-0.5 z-[2] grid size-[22px] place-items-center rounded-full bg-foreground/60 text-background backdrop-blur-[10px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring${sheet ? " after:absolute after:-inset-2.5 after:content-['']" : ""}`}
      style={{ left: `calc(50% - ${size / 2}px - 8px)` }}
    >
      <Minus className="size-3" strokeWidth={3} aria-hidden="true" />
    </button>
  );
}

export function AppTile({ app, embedded, onOpen, ...props }: TileProps & { app: DrawerApp; embedded: boolean; onOpen: (app: DrawerApp, from?: Element) => void }) {
  const t = useTranslations("appDrawer");
  const shell = useTranslations("shell");
  const state = appState(app.status);
  const stateText = state.kind === "ready" ? "" : shell(`state.${state.kind}`);
  const label = [app.name, stateText, app.new ? t("newApp") : ""].filter(Boolean).join(", ");
  const body = (
    <>
      <IconWell id={app.id} size={props.size} wiggle={props.wiggle}>
        <span className={`${ICON_MOTION} group-hover/hit:scale-[1.045] group-active/hit:scale-[.93]`}>
          <DrawerIcon app={app} size={props.size} dimmed={!state.openable} />
        </span>
      </IconWell>
      <Name text={app.name} isNew={app.new} sheet={props.sheet} />
      {stateText && <span className={`-mt-1 text-[11px] leading-tight ${state.kind === "notResponding" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}`}>{stateText}</span>}
    </>
  );
  let hit: ReactNode;
  if (props.editing) {
    hit = (
      <button
        type="button"
        aria-label={app.name}
        aria-describedby={props.hintId}
        className={`${HIT} cursor-grab active:cursor-grabbing`}
        onPointerDown={(event) => props.onPointerDown(event, props.itemKey)}
        onKeyDown={(event) => props.onMoveKey(event, props.itemKey)}
      >
        {body}
      </button>
    );
  } else if (state.openable && app.url) {
    hit = (
      <a
        href={app.url}
        target={embedded ? "_top" : undefined}
        draggable={false}
        aria-label={label}
        className={`group/hit ${HIT} text-foreground no-underline`}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; // a new tab: let the browser do it
          event.preventDefault();
          onOpen(app, event.currentTarget);
        }}
      >
        {body}
      </a>
    );
  } else {
    hit = <button type="button" aria-disabled="true" aria-label={label} className={`${HIT} cursor-default`}>{body}</button>;
  }
  return (
    <TileFrame itemKey={props.itemKey} editing={props.editing} placeholder={props.placeholder} minus={
      <MinusButton label={t("takeOut", { name: app.name })} size={props.size} sheet={props.sheet} onClick={() => props.onTakeOut(props.itemKey)} />
    }>
      {hit}
    </TileFrame>
  );
}

export function FolderTile({ folder, members, onOpenFolder, ...props }: TileProps & { folder: DrawerFolder; members: DrawerApp[]; onOpenFolder: (id: string) => void }) {
  const t = useTranslations("appDrawer");
  return (
    <TileFrame itemKey={props.itemKey} editing={props.editing} placeholder={props.placeholder} minus={
      <MinusButton label={t("takeOut", { name: folder.name })} size={props.size} sheet={props.sheet} onClick={() => props.onTakeOut(props.itemKey)} />
    }>
      <button
        type="button"
        data-drawer-folder={folder.id}
        aria-label={props.editing ? folder.name : t("folderLabel", { name: folder.name, count: members.length })}
        aria-describedby={props.editing ? props.hintId : undefined}
        className={`group/hit ${HIT}${props.editing ? " cursor-grab active:cursor-grabbing" : ""}`}
        onPointerDown={props.editing ? (event) => props.onPointerDown(event, props.itemKey) : undefined}
        onKeyDown={props.editing ? (event) => props.onMoveKey(event, props.itemKey) : undefined}
        onClick={props.editing ? undefined : () => onOpenFolder(folder.id)}
      >
        <IconWell id={folder.id} size={props.size} wiggle={props.wiggle}>
          <span className={`${ICON_MOTION}${props.editing ? "" : " group-hover/hit:scale-[1.045] group-active/hit:scale-[.93]"}`}>
            <FolderIcon members={members} size={props.size} />
          </span>
        </IconWell>
        <Name text={folder.name} sheet={props.sheet} />
      </button>
    </TileFrame>
  );
}

export function AddTile({ size, sheet, onAdd }: { size: number; sheet: boolean; onAdd: () => void }) {
  const t = useTranslations("appDrawer");
  return (
    <div data-flip-key="add" className="relative flex min-w-0 flex-col items-center rounded-2xl px-0.5 pb-1.5 pt-2">
      <button type="button" className={HIT} onClick={onAdd}>
        <span className="grid place-items-center rounded-[23%] bg-foreground/[0.06] text-muted-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_12%,transparent)]" style={{ width: size, height: size }}>
          <Plus className="size-[45%]" strokeWidth={1.75} aria-hidden="true" />
        </span>
        <Name text={t("addApp")} sheet={sheet} />
      </button>
    </div>
  );
}

/** A row with the app and Pin (or Pinned): search results and an empty drawer's suggestions. */
export function AppRow({ app, pinned, embedded, sheet, where, onOpen, onTogglePin }: {
  app: DrawerApp;
  pinned: boolean;
  embedded: boolean;
  sheet: boolean;
  /** A second line (the folder the app is in). */
  where?: string;
  onOpen: (app: DrawerApp, from?: Element) => void;
  onTogglePin: (app: DrawerApp) => void;
}) {
  const t = useTranslations("appDrawer");
  const shell = useTranslations("shell");
  const state = appState(app.status);
  const stateText = state.kind === "ready" ? "" : shell(`state.${state.kind}`);
  const second = [where, stateText].filter(Boolean).join(", ");
  const content = (
    <>
      <DrawerIcon app={app} size={sheet ? 40 : 38} dimmed={!state.openable} />
      <span className="min-w-0 flex-1">
        <span className={`block truncate ${sheet ? "text-[15px]" : "text-[14.5px]"}`}>
          {app.new && <span className="mr-[5px] inline-block size-[7px] rounded-full bg-primary align-[1px]" role="img" aria-label={t("newApp")} />}
          {app.name}
        </span>
        {second && <small className="block truncate text-[12px] text-muted-foreground">{second}</small>}
      </span>
    </>
  );
  const rowHit = "flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left text-foreground no-underline outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
  return (
    <div data-flip-key={`app:${app.id}`} data-drawer-row={app.id} className={`flex items-center gap-3 rounded-xl px-2 hover:bg-foreground/[0.06] ${sheet ? "min-h-14 py-1" : "py-1.5"}`}>
      {state.openable && app.url ? (
        <a
          href={app.url}
          target={embedded ? "_top" : undefined}
          draggable={false}
          className={rowHit}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            onOpen(app, event.currentTarget);
          }}
        >
          {content}
        </a>
      ) : (
        <span className={rowHit} aria-disabled="true">{content}</span>
      )}
      <button
        type="button"
        aria-pressed={pinned}
        aria-label={pinned ? t("takeOut", { name: app.name }) : t("pinApp", { name: app.name })}
        onClick={() => onTogglePin(app)}
        className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-[13px] text-[13.5px] font-medium outline-none transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
          sheet ? "h-11" : "h-8"
        } ${pinned ? "bg-primary/12 text-primary hover:bg-primary/18" : "bg-foreground/[0.06] text-foreground hover:bg-foreground/[0.11]"}`}
      >
        {pinned ? <Pin className="size-4" strokeWidth={1.75} aria-hidden="true" /> : <Plus className="size-4" strokeWidth={1.75} aria-hidden="true" />}
        {pinned ? t("pinned") : t("pin")}
      </button>
    </div>
  );
}
