"use client";

/**
 * The wallpaper gallery: every wallpaper drawn as itself (live tiles at the preview rate), in four
 * sections (Live, Time of day and weather, Your own, Plain colours). A tap shows it on the real home at
 * once; Done saves it, Cancel or Esc puts the saved one back (the owner of the state does both: the
 * home's edit toolbar or the phone's sheet). The footer, for a live wallpaper other than Weather: the
 * colours, the React to mouse switch and More settings.
 *
 * The state is plain logic in wallpaper-gallery-state.ts.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, ImagePlus } from "lucide-react";
import { Slider } from "@/components/ui/slider";
import { LiveWallpaper } from "./live-wallpaper";
import { COLOR_PRESETS, DEFAULT_CUSTOMIZATION } from "./shared";
import { COLOR_PRESET_IDS, CUSTOMIZATION_RANGES, TIME_PRESET, WEATHER_STYLE, safeImageUrl, type WallpaperPreset } from "./background-config";
import {
  gallerySections,
  isSelected,
  pickImage,
  pickTile,
  setColours,
  setCustom,
  setReacts,
  setStill,
  showsFooter,
  tilePreset,
  type CustomKey,
  type GallerySectionId,
  type GalleryState,
  type GalleryTile,
} from "./wallpaper-gallery-state";
import { useHomeWeather } from "./use-home-weather";
import { WEATHER_APP_ID, wallpaperWeather, weatherTileLine } from "./weather";

const WALLPAPER_MAX_BYTES = 20 * 1024 * 1024;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];

function subscribeCoarse(fn: () => void) {
  const mq = window.matchMedia("(pointer: coarse)");
  mq.addEventListener("change", fn);
  return () => mq.removeEventListener("change", fn);
}
/** Whether this screen is used by touch (React to touch instead of React to mouse). */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribeCoarse, () => window.matchMedia("(pointer: coarse)").matches, () => false);
}

interface GalleryProps {
  state: GalleryState;
  /** Takes the next state as React's setState does (a function of the latest one). */
  onChange: (update: (state: GalleryState) => GalleryState) => void;
  isDark: boolean;
}

/** Cancel and Done, for the panel's or the sheet's header. */
export function WallpaperGalleryActions({ onCancel, onDone, saving }: { onCancel: () => void; onDone: () => void; saving: boolean }) {
  const t = useTranslations("wallpaperGallery");
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <button type="button" onClick={onCancel} className="h-9 rounded-lg px-3 text-sm font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
        {t("cancel")}
      </button>
      <button
        type="button"
        onClick={onDone}
        disabled={saving}
        className="h-9 rounded-lg bg-primary px-3.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {t("done")}
      </button>
    </div>
  );
}

/** The sections of tiles. `ownImageUrl` is the person's uploaded photo, if any. */
export function WallpaperGallerySections({
  state,
  onChange,
  isDark,
  ownImageUrl,
  onOwnImage,
  isAdmin,
}: GalleryProps & {
  ownImageUrl: string | null;
  onOwnImage: (url: string) => void;
  /** Only an admin is sent to the Market for the Weather app. */
  isAdmin: boolean;
}) {
  const t = useTranslations("wallpaperGallery");
  const names = useTranslations("wallpapers");
  const savedImage = state.saved.type === "image" ? safeImageUrl(state.saved.settings.imageUrl) : null;
  const sections = gallerySections({ ownImageUrl: ownImageUrl ?? savedImage });

  const name = (tile: GalleryTile): ReactNode => {
    switch (tile.kind) {
      case "animated": {
        const own = names(`${tile.style}.name`);
        if (tile.style === WEATHER_STYLE) return own;
        if (tile.preset === TIME_PRESET && !tile.followsColours) return t("throughTheDay", { name: own });
        return own;
      }
      case "upload": return ownImageUrl || savedImage ? t("chooseAnother") : t("choosePhoto");
      case "image": return t("yourPhoto");
      case "solid": return t(`plain.${tile.colour.id}`);
    }
  };

  return (
    <div className="pb-2">
      {sections.map((section) => (
        <section key={section.id} aria-labelledby={`wallpaper-section-${section.id}`} className="pt-4">
          <h3 id={`wallpaper-section-${section.id}`} className="text-[15px] font-semibold">{t(`sections.${section.id}.title`)}</h3>
          <p className="mb-2.5 mt-0.5 text-[13px] text-muted-foreground">{t(`sections.${section.id}.note` as `sections.${GallerySectionId}.note`)}</p>
          <div className="grid grid-cols-2 gap-x-3 gap-y-3.5">
            {section.tiles.map((tile) =>
              tile.kind === "upload" ? (
                <UploadTile key={tile.key} label={name(tile)} onUploaded={(url) => { onOwnImage(url); onChange((s) => pickImage(s, url)); }} />
              ) : (
                <Tile
                  key={tile.key}
                  tile={tile}
                  state={state}
                  isDark={isDark}
                  isAdmin={isAdmin}
                  label={name(tile)}
                  description={tile.kind === "animated" ? names(`${tile.style}.description`) : undefined}
                  onPick={() => onChange((s) => pickTile(s, tile))}
                />
              ),
            )}
          </div>
        </section>
      ))}
    </div>
  );
}

function Tile({ tile, state, isDark, isAdmin, label, description, onPick }: {
  tile: Exclude<GalleryTile, { kind: "upload" }>;
  state: GalleryState;
  isDark: boolean;
  isAdmin: boolean;
  label: ReactNode;
  description?: string;
  onPick: () => void;
}) {
  const t = useTranslations("wallpaperGallery");
  const selected = isSelected(tile, state);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        aria-pressed={selected}
        title={description}
        onClick={onPick}
        className={`relative aspect-[16/10] overflow-hidden rounded-lg border border-border bg-muted text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
          selected ? "outline outline-[3px] outline-offset-2 outline-primary" : "hover:border-input"
        }`}
      >
        <TilePicture tile={tile} state={state} isDark={isDark} />
        <span className="sr-only">{label}</span>
      </button>
      <span className={`text-[13px] leading-tight ${selected ? "font-semibold" : ""}`} aria-hidden="true">
        {label}
        {tile.kind === "animated" && tile.isNew && <em className="ml-1 text-xs font-semibold not-italic text-primary">{t("new")}</em>}
      </span>
      {tile.kind === "animated" && tile.style === WEATHER_STYLE && <WeatherLine isAdmin={isAdmin} />}
    </div>
  );
}

function TilePicture({ tile, state, isDark }: { tile: Exclude<GalleryTile, { kind: "upload" }>; state: GalleryState; isDark: boolean }) {
  switch (tile.kind) {
    case "animated":
      return (
        <LiveWallpaper
          style={tile.style}
          preset={tilePreset(tile, state)}
          customization={DEFAULT_CUSTOMIZATION}
          isDark={isDark}
          preview
        />
      );
    case "image":
      return <span className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url("${tile.imageUrl}")` }} />;
    case "solid":
      return <span className="absolute inset-0" style={{ background: tile.colour.value }} />;
  }
}

/** Under the Weather tile: its weather and place, or what is missing, with where to get it (a member: whom to ask). */
function WeatherLine({ isAdmin }: { isAdmin: boolean }) {
  const t = useTranslations("wallpaperGallery.weatherLine");
  const kinds = useTranslations("wallpaperGallery.weatherKinds");
  const state = useHomeWeather(true);
  const [openedAt] = useState(() => Date.now());
  const line = weatherTileLine(wallpaperWeather(state, Math.max(openedAt, state.lastAt ?? 0)));
  const [weatherUrl, setWeatherUrl] = useState<string | null>(null);
  useEffect(() => {
    if (line.link !== "weather") return;
    let stopped = false;
    fetch("/api/v1/apps/drawer")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: unknown) => {
        const list = Array.isArray(data) ? data : Array.isArray((data as { apps?: unknown })?.apps) ? (data as { apps: unknown[] }).apps : [];
        const app = list.find((a) => (a as { id?: unknown })?.id === WEATHER_APP_ID) as { url?: unknown } | undefined;
        if (!stopped && typeof app?.url === "string") setWeatherUrl(app.url);
      })
      .catch(() => undefined);
    return () => { stopped = true; };
  }, [line.link]);

  const text = line.key === "ok"
    ? t("ok", { weather: kinds(line.kind ?? "clear"), place: line.place ?? "" })
    : line.key === "okNoPlace"
      ? t("okNoPlace", { weather: kinds(line.kind ?? "clear") })
      : t(line.key);
  const ask = line.link === "market" && !isAdmin;
  const href = line.link === "market" ? (isAdmin ? "/market" : null) : line.link === "weather" ? weatherUrl : null;
  return (
    <small className={`block text-[12px] leading-snug ${line.warn ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}>
      {line.key === "oldApp" && ask ? null : text}
      {ask && <>{" "}{t(line.key === "oldApp" ? "askToUpdate" : "askToAdd")}</>}
      {href && (
        <>
          {" "}
          <a href={href} className="font-medium text-primary underline-offset-2 hover:underline">
            {line.link === "market" ? t(line.key === "oldApp" ? "updateWeather" : "getWeather") : t("openWeather")}
          </a>
        </>
      )}
    </small>
  );
}

/** Upload state of the Your own tile. */
type UploadState = { kind: "idle" } | { kind: "sending"; percent: number } | { kind: "failed"; message: string };

function UploadTile({ label, onUploaded }: { label: ReactNode; onUploaded: (url: string) => void }) {
  const t = useTranslations("wallpaperGallery.upload");
  const input = useRef<HTMLInputElement>(null);
  const [upload, setUpload] = useState<UploadState>({ kind: "idle" });
  const request = useRef<XMLHttpRequest | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const send = (file: File) => {
    if (!PHOTO_TYPES.includes(file.type)) { setUpload({ kind: "failed", message: t("notPhoto") }); return; }
    if (file.size > WALLPAPER_MAX_BYTES) { setUpload({ kind: "failed", message: t("tooLarge") }); return; }
    const form = new FormData();
    form.append("type", "wallpaper");
    form.append("file", file);
    const xhr = new XMLHttpRequest();
    request.current = xhr;
    xhr.open("POST", "/api/v1/user-assets/upload");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) setUpload({ kind: "sending", percent: Math.round((e.loaded / e.total) * 100) });
    };
    xhr.onload = () => {
      request.current = null;
      let body: { url?: unknown } | null = null;
      try { body = JSON.parse(xhr.responseText) as { url?: unknown }; } catch { body = null; }
      if (xhr.status === 201 && typeof body?.url === "string") {
        setUpload({ kind: "idle" });
        onUploaded(body.url);
      } else {
        setUpload({ kind: "failed", message: xhr.status === 413 ? t("tooLarge") : xhr.status === 400 ? t("notPhoto") : t("failed") });
      }
    };
    xhr.onerror = () => { request.current = null; setUpload({ kind: "failed", message: t("failed") }); };
    setUpload({ kind: "sending", percent: 0 });
    xhr.send(form);
  };

  const sending = upload.kind === "sending";
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        onClick={() => input.current?.click()}
        disabled={sending}
        aria-busy={sending}
        className="relative grid aspect-[16/10] place-items-center overflow-hidden rounded-lg border border-dashed border-input bg-muted/60 text-muted-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {sending ? (
          <span className="flex w-3/4 flex-col items-center gap-2 text-[12px]">
            {t("sending", { percent: upload.percent })}
            <span className="h-1 w-full overflow-hidden rounded-full bg-border" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={upload.percent}>
              <span className="block h-full bg-primary" style={{ width: `${upload.percent}%` }} />
            </span>
          </span>
        ) : (
          <ImagePlus className="size-7" aria-hidden="true" />
        )}
        <span className="sr-only">{label}</span>
      </button>
      <span className="text-[13px] leading-tight" aria-hidden="true">{label}</span>
      {upload.kind === "failed" && <small className="text-[12px] leading-snug text-destructive" role="alert">{upload.message}</small>}
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) send(file);
        }}
      />
    </div>
  );
}

const swatchBackground = (preset: WallpaperPreset) => {
  if (preset === TIME_PRESET) return "linear-gradient(135deg,#1b1533,#fb923c 45%,#38bdf8)";
  const p = COLOR_PRESETS[preset];
  return `linear-gradient(135deg, ${p.colors[0]}, ${p.colors[2]} 60%, ${p.colors[4]})`;
};

/** Colours, React to mouse, and More settings; shown only for a live wallpaper other than Weather. */
export function WallpaperGalleryFooter({ state, onChange }: Omit<GalleryProps, "isDark">) {
  const t = useTranslations("wallpaperGallery");
  const coarse = useCoarsePointer();
  const [more, setMore] = useState(false);
  if (!showsFooter(state)) return null;
  const preset = state.draft.settings.animatedPreset;
  const reacts = state.customization.reactsToPointer !== false;
  const c = { ...DEFAULT_CUSTOMIZATION, ...state.customization };
  const slider = (key: CustomKey, label: string) => (
    <label className="flex flex-col gap-1.5 text-[13px] text-muted-foreground">
      {label}
      <Slider
        value={[c[key]]}
        min={key === "reactivity" ? 0.2 : CUSTOMIZATION_RANGES[key][0]}
        max={CUSTOMIZATION_RANGES[key][1]}
        step={0.1}
        onValueChange={([v]) => onChange((s) => setCustom(s, key, v))}
        aria-label={label}
      />
    </label>
  );

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold">{t("colours")}</span>
        <div role="radiogroup" aria-label={t("colours")} className="-mx-1 flex gap-1 overflow-x-auto px-1 py-0.5">
          {([TIME_PRESET, ...COLOR_PRESET_IDS] as WallpaperPreset[]).map((id) => {
            const label = t(`colourNames.${id}`);
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={preset === id}
                aria-label={label}
                title={label}
                onClick={() => onChange((s) => setColours(s, id))}
                className={`size-[30px] shrink-0 rounded-full border-2 p-[3px] focus-visible:outline-2 focus-visible:outline-ring ${preset === id ? "border-primary" : "border-transparent"}`}
              >
                <i className="block size-full rounded-full" style={{ background: swatchBackground(id) }} />
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          role="switch"
          aria-checked={reacts}
          onClick={() => onChange((s) => setReacts(s, !reacts))}
          className="mr-auto inline-flex min-h-9 items-center gap-2 text-[13px] focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span aria-hidden="true" className={`relative h-5 w-[34px] shrink-0 rounded-full transition-colors ${reacts ? "bg-primary" : "bg-border"}`}>
            <span className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-white shadow transition-transform ${reacts ? "translate-x-[14px]" : ""}`} />
          </span>
          {coarse ? t("reactToTouch") : t("reactToMouse")}
        </button>
        <button
          type="button"
          aria-expanded={more}
          onClick={() => setMore((m) => !m)}
          className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[13px] font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          {t("moreSettings")}
          <ChevronDown className={`size-4 transition-transform ${more ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
      </div>
      {more && (
        <div className="grid grid-cols-2 gap-x-5 gap-y-3 pb-1">
          {slider("speed", t("speed"))}
          {slider("scale", t("size"))}
          {slider("intensity", t("strength"))}
          {reacts && slider("reactivity", t("howMuchItReacts"))}
          <label className="col-span-2 flex items-center gap-2 text-[13px]">
            <input type="checkbox" checked={state.still} onChange={(e) => { const still = e.target.checked; onChange((s) => setStill(s, still)); }} className="size-4 accent-primary" />
            {t("turnOffAnimation")}
          </label>
        </div>
      )}
    </div>
  );
}
