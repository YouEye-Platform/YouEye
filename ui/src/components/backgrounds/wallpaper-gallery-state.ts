/**
 * The wallpaper gallery's content and state, as plain logic (tested without a browser).
 *
 * The gallery keeps the saved wallpaper and a draft. A tap on a tile makes the draft that wallpaper (the
 * home shows it at once); Done saves the draft with one PUT when it differs from the saved one; Cancel
 * or Esc puts the saved one back. A colour chosen in the footer applies to the draft and to every Live
 * tile, so each pattern shows in it. The React to mouse switch, More settings and Turn off animation
 * are the person's and stay when another live wallpaper is picked.
 */

import {
  CLASSIC_STYLES,
  DEFAULT_BACKGROUND,
  NEW_STYLES,
  TIME_PRESET,
  WALLPAPER_DEFAULT_PRESETS,
  WEATHER_STYLE,
  normalizeBackground,
  normalizeCustomization,
  type AnimatedStyle,
  type BackgroundConfig,
  type WallpaperCustomization,
  type WallpaperPreset,
} from "./background-config";

export type GallerySectionId = "live" | "time" | "own" | "plain";

export interface PlainColour {
  id: "slate" | "mist" | "harbor" | "clay" | "dusk";
  value: string;
}

/** Still colours, the gentlest on a battery (saved as a solid wallpaper, a gradient where two colours). */
export const PLAIN_COLOURS: readonly PlainColour[] = [
  { id: "slate", value: "#1f2a33" },
  { id: "mist", value: "linear-gradient(160deg, #e8eef2, #c9d6de)" },
  { id: "harbor", value: "linear-gradient(160deg, #0f3d4c, #2a7a86)" },
  { id: "clay", value: "linear-gradient(160deg, #f3e1d6, #c98468)" },
  { id: "dusk", value: "linear-gradient(160deg, #2d2350, #d9775a)" },
];

/** The live wallpapers YouEye had before, the default first. */
export const CLASSIC_GALLERY_ORDER: readonly AnimatedStyle[] = [
  "smooth-wavy",
  ...CLASSIC_STYLES.filter((id) => id !== "smooth-wavy"),
];

/** The patterns shown again in Time of day colours, after Weather. */
export const TIME_OF_DAY_STYLES: readonly AnimatedStyle[] = ["liquid", "aurora", "horizon"];

export type GalleryTile =
  | {
      key: string;
      kind: "animated";
      style: AnimatedStyle;
      /** The tile's colours: a preset, or Time of day. */
      preset: WallpaperPreset;
      /** A Live tile takes the colour chosen in the footer. */
      followsColours: boolean;
      isNew: boolean;
    }
  | { key: string; kind: "upload" }
  | { key: string; kind: "image"; imageUrl: string }
  | { key: string; kind: "solid"; colour: PlainColour };

export interface GallerySection {
  id: GallerySectionId;
  tiles: GalleryTile[];
}

/** The gallery's sections in order: Live, Time of day and weather, Your own, Plain colours. */
export function gallerySections({ ownImageUrl }: { ownImageUrl: string | null }): GallerySection[] {
  const live: GalleryTile[] = [
    ...NEW_STYLES.map((style) => ({
      key: `live:${style}`,
      kind: "animated" as const,
      style,
      preset: WALLPAPER_DEFAULT_PRESETS[style],
      followsColours: true,
      isNew: true,
    })),
    ...CLASSIC_GALLERY_ORDER.map((style) => ({
      key: `live:${style}`,
      kind: "animated" as const,
      style,
      preset: WALLPAPER_DEFAULT_PRESETS[style],
      followsColours: true,
      isNew: false,
    })),
  ];
  const time: GalleryTile[] = [WEATHER_STYLE, ...TIME_OF_DAY_STYLES].map((style) => ({
    key: `time:${style}`,
    kind: "animated" as const,
    style,
    preset: TIME_PRESET,
    followsColours: false,
    isNew: false,
  }));
  const own: GalleryTile[] = [{ key: "upload", kind: "upload" }];
  if (ownImageUrl) own.push({ key: "image", kind: "image", imageUrl: ownImageUrl });
  const plain: GalleryTile[] = PLAIN_COLOURS.map((colour) => ({ key: `solid:${colour.id}`, kind: "solid" as const, colour }));
  return [
    { id: "live", tiles: live },
    { id: "time", tiles: time },
    { id: "own", tiles: own },
    { id: "plain", tiles: plain },
  ];
}

export interface GalleryState {
  saved: BackgroundConfig;
  draft: BackgroundConfig;
  /** The colour chosen in the footer since the gallery opened (null: each Live tile in its own). */
  pickedPreset: WallpaperPreset | null;
  /** The person's settings for live wallpapers, kept across picks. */
  customization: WallpaperCustomization;
  still: boolean;
}

export function openGallery(savedRaw: unknown): GalleryState {
  const saved = normalizeBackground(savedRaw);
  const animated = saved.type === "animated";
  return {
    saved,
    draft: saved,
    pickedPreset: null,
    customization: animated ? normalizeCustomization(saved.settings.customization) : normalizeCustomization(undefined),
    still: animated && saved.settings.disableAnimations === true,
  };
}

/** The colours a tile is drawn in now. */
export function tilePreset(tile: GalleryTile & { kind: "animated" }, state: Pick<GalleryState, "pickedPreset">): WallpaperPreset {
  return tile.followsColours && state.pickedPreset ? state.pickedPreset : tile.preset;
}

function animatedConfig(style: AnimatedStyle, preset: WallpaperPreset, customization: WallpaperCustomization, still: boolean): BackgroundConfig {
  return {
    type: "animated",
    settings: {
      animatedStyle: style,
      animatedPreset: style === WEATHER_STYLE ? TIME_PRESET : preset,
      customization: { ...customization },
      ...(still ? { disableAnimations: true } : {}),
    },
  };
}

/** What a tile shows the home as (and the draft becomes) when tapped; null for the upload tile. */
export function tileConfig(tile: GalleryTile, state: GalleryState): BackgroundConfig | null {
  switch (tile.kind) {
    case "animated":
      return animatedConfig(tile.style, tilePreset(tile, state), state.customization, state.still);
    case "image":
      return { type: "image", settings: { imageUrl: tile.imageUrl } };
    case "solid":
      return { type: "solid", settings: { solidColor: tile.colour.value } };
    case "upload":
      return null;
  }
}

export function pickTile(state: GalleryState, tile: GalleryTile): GalleryState {
  const draft = tileConfig(tile, state);
  return draft ? { ...state, draft } : state;
}

/** The person's own photo, just uploaded: the draft at once. */
export function pickImage(state: GalleryState, imageUrl: string): GalleryState {
  return { ...state, draft: { type: "image", settings: { imageUrl } } };
}

/** Whether a tile is the wallpaper in the draft ("Aurora" and "Aurora, through the day" are two choices). */
export function isSelected(tile: GalleryTile, state: GalleryState): boolean {
  const d = state.draft;
  switch (tile.kind) {
    case "animated": {
      if (d.type !== "animated" || d.settings.animatedStyle !== tile.style) return false;
      if (tile.style === WEATHER_STYLE) return true;
      return (d.settings.animatedPreset === TIME_PRESET) === (tilePreset(tile, state) === TIME_PRESET);
    }
    case "image":
      return d.type === "image" && d.settings.imageUrl === tile.imageUrl;
    case "solid":
      return d.type === "solid" && d.settings.solidColor === tile.colour.value;
    case "upload":
      return false;
  }
}

/** The footer (colours, React to mouse, More settings) is for a live wallpaper other than Weather. */
export function showsFooter(state: GalleryState): boolean {
  return state.draft.type === "animated" && state.draft.settings.animatedStyle !== WEATHER_STYLE;
}

function withDraftSettings(state: GalleryState, next: Partial<Pick<GalleryState, "customization" | "still" | "pickedPreset">>): GalleryState {
  const merged = { ...state, ...next };
  const d = merged.draft;
  if (d.type !== "animated" || !d.settings.animatedStyle) return merged;
  const preset = next.pickedPreset ?? d.settings.animatedPreset ?? DEFAULT_BACKGROUND.settings.animatedPreset!;
  return { ...merged, draft: animatedConfig(d.settings.animatedStyle, preset, merged.customization, merged.still) };
}

/** A colour from the footer: the draft takes it, and so does every Live tile. */
export function setColours(state: GalleryState, preset: WallpaperPreset): GalleryState {
  return withDraftSettings(state, { pickedPreset: preset });
}

/** The React to mouse (React to touch) switch. */
export function setReacts(state: GalleryState, on: boolean): GalleryState {
  return withDraftSettings(state, { customization: { ...state.customization, reactsToPointer: on } });
}

export type CustomKey = "speed" | "scale" | "intensity" | "reactivity";

/** A More settings slider. */
export function setCustom(state: GalleryState, key: CustomKey, value: number): GalleryState {
  const customization = normalizeCustomization({ ...state.customization, [key]: value });
  if (state.customization.reactsToPointer !== undefined) customization.reactsToPointer = state.customization.reactsToPointer;
  return withDraftSettings(state, { customization });
}

/** Turn off animation: one still frame. */
export function setStill(state: GalleryState, still: boolean): GalleryState {
  return withDraftSettings(state, { still });
}

/** Cancel or Esc: the saved wallpaper again. */
export function cancelGallery(state: GalleryState): GalleryState {
  return openGallery(state.saved);
}

const sameWallpaper = (a: BackgroundConfig, b: BackgroundConfig) =>
  JSON.stringify(normalizeBackground(a)) === JSON.stringify(normalizeBackground(b));

/** Done: the wallpaper to save (one PUT), or null when nothing changed. */
export function wallpaperToSave(state: GalleryState): BackgroundConfig | null {
  return sameWallpaper(state.draft, state.saved) ? null : state.draft;
}

/**
 * The open gallery was started from a wallpaper an earlier gallery's save was storing, and that save
 * failed: it now starts from `stored`, the wallpaper really saved (Cancel puts that back). A draft not
 * touched since the gallery opened becomes it too, so the home shows the truth; a pick made meanwhile
 * (even of `stored` itself) stays, and Done saves it.
 */
export function rebaseGallery(state: GalleryState, stored: unknown): GalleryState {
  const saved = normalizeBackground(stored);
  // openGallery's draft is its saved wallpaper itself; every pick makes a new one
  if (state.draft === state.saved) return openGallery(saved);
  return { ...state, saved };
}
