/**
 * The server's logo for the box's own screen (the picture on a monitor at the box).
 *
 * The logo is the shared Title Studio design. Its drawing needs filters, patterns and fonts that the screen's
 * program does not have, and that program must show it while the dashboard is down. So the dashboard draws the
 * picture: a transparent PNG in its data folder, after every save and once at its start. No design (a style from
 * before Title Studio) or a failed drawing removes it, and the screen shows the server's name instead: an old
 * logo never stays.
 */

import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { designSchema, type Design } from "@youeye/branding";
import { prepareDesign, renderSvg } from "@youeye/branding/server";
import { BRANDING_DIR } from "./persistent-assets";

export const SCREEN_LOGO = "screen-logo.png";

// The screen scales by these (installer/internal/boxscreen): a title alone is at most TITLE_HEIGHT high; with its
// sticker above it, the two share HEIGHT.
const WIDTH = 2400;
const HEIGHT = 1000;
const TITLE_HEIGHT = 755;
const STICKER = 378;
const STICKER_GAP = 67;

/** The saved look: the part of `site_name_style` this needs. */
export interface ScreenLook {
  mytitle?: unknown;
  showHeaderLogo?: unknown;
}

/** The picture of a design as its dark theme shows it, with the sticker above the title when that is switched on. */
export async function drawScreenLogo(input: Design, sticker: boolean, fontDirectory = join(process.cwd(), "public/mytitle/fonts")): Promise<Buffer> {
  const sharp = (await import("sharp")).default;
  const design = await prepareDesign(input, fontDirectory);
  const svg = renderSvg(design, "dark", "title", "screen", false, true);
  const [, width, height] = /^<svg [^>]*?width="([\d.]+)" height="([\d.]+)"/.exec(svg) ?? [];
  if (!Number(width) || !Number(height)) throw new Error("The title has no size");
  const room = sticker ? HEIGHT - STICKER - STICKER_GAP : TITLE_HEIGHT;
  const scale = Math.min(WIDTH / Number(width), room / Number(height));
  const size = { width: Math.max(1, Math.floor(Number(width) * scale)), height: Math.max(1, Math.floor(Number(height) * scale)) };
  const title = await sharp(Buffer.from(svg), { density: 72 * scale }).resize({ ...size, fit: "fill" }).png().toBuffer();
  if (!sticker) return title;
  const icon = await sharp(Buffer.from(renderSvg(design, "dark", "icon", "screen", false)), { density: 72 * (STICKER / 256) })
    .resize(STICKER, STICKER).png().toBuffer();
  const canvas = { width: Math.max(size.width, STICKER), height: STICKER + STICKER_GAP + size.height };
  return sharp({ create: { ...canvas, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([
    { input: icon, left: Math.floor((canvas.width - STICKER) / 2), top: 0 },
    { input: title, left: Math.floor((canvas.width - size.width) / 2), top: STICKER + STICKER_GAP },
  ]).png().toBuffer();
}

/**
 * Keeps one picture in step with what is saved. `refresh` may be called at any time: one drawing runs at a time, and
 * a call during it draws once more from what is saved then. It never throws; false says the saved look could not be read.
 */
export function screenLogoKeeper(options: {
  directory: string;
  saved: () => Promise<ScreenLook | null>;
  draw?: (design: Design, sticker: boolean) => Promise<Buffer>;
}) {
  const target = join(options.directory, SCREEN_LOGO);
  const draw = options.draw ?? drawScreenLogo;
  let running: Promise<boolean> | null = null;
  let again = false;

  async function once(): Promise<boolean> {
    let look: ScreenLook | null;
    try {
      look = await options.saved();
    } catch (error) {
      // What is saved is unknown, so the picture of the last known look stays.
      console.warn("[screen-logo] the saved look could not be read:", error);
      return false;
    }
    const staging = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      if (!look?.mytitle) {
        await rm(target, { force: true });
        return true;
      }
      const picture = await draw(designSchema.parse(look.mytitle), look.showHeaderLogo === true);
      await mkdir(options.directory, { recursive: true });
      await writeFile(staging, picture);
      await rename(staging, target);
    } catch (error) {
      console.warn("[screen-logo] the server's logo could not be drawn; the box's screen shows its name:", error);
      await Promise.all([staging, target].map((file) => rm(file, { force: true }).catch(() => undefined)));
    }
    return true;
  }

  return function refresh(): Promise<boolean> {
    again = true;
    running ??= (async () => {
      let read = true;
      while (again) {
        again = false;
        read = await once();
      }
      running = null;
      return read;
    })();
    return running;
  };
}

/** Reads the saved look without touching the database's schema: at an update's start that is another step's work. */
async function savedLook(): Promise<ScreenLook | null> {
  const { db } = await import("@/db");
  const { systemSettings } = await import("@/db/schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, "site_name_style"));
  return (row?.value as ScreenLook | undefined) ?? null;
}

/** Draws the picture of what is saved now. A save does not wait for it. */
export const refreshScreenLogo = screenLogoKeeper({ directory: BRANDING_DIR, saved: savedLook });

/** At the dashboard's start: tries until the saved look could be read (the database may come up later). */
export async function refreshScreenLogoAtStart(refresh = refreshScreenLogo, wait = 15_000, tries = 40): Promise<void> {
  while (!await refresh() && --tries > 0) {
    await new Promise<void>((resolve) => { setTimeout(resolve, wait).unref(); });
  }
}
