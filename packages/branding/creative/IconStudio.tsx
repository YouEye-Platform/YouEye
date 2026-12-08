import { useId, useRef, useState, type CSSProperties } from "react";
import { Moon, Shuffle, Sun, X } from "lucide-react";
import { Artwork } from "../components";
import icons from "../lib/icons.json";
import type { Design, Theme } from "../lib/design";
import { emojiChoices, symbolGroups } from "../lib/icon-styles";
import { ImageReadError, readImage, type ImageReadErrorCode } from "../lib/image";
import { useBrandingTranslations } from "../locale";
import type { BrandingTranslator } from "../messages";
import { categoryLabel, iconFinishLabel, iconShapeLabel, paletteLabel, symbolLabel } from "../labels";
import { Art, type CreativeProps } from "./shared";
import { RowGroup, TileGrid, type GalleryContext, type RowSpec } from "./Rows";
import {
  colourIndex,
  colourOptions,
  letterIdeas,
  madeFor,
  nameSymbols,
  pictureDeck,
  pictureId,
  pictureOf,
  shapeIndex,
  shapeOptions,
  shuffleIcon,
  withColours,
  withPicture,
  withShape,
  initials,
  type ColourOption,
  type IconLocks,
  type Picture,
  type ShapeOption,
} from "./icon-options";

type Part = keyof IconLocks;
const parts: Part[] = ["picture", "shape", "colour"];
const searchable = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

export function pictureLabel(t: BrandingTranslator, p: Picture) {
  return p.kind === "symbol"
    ? symbolLabel(t, p.symbol)
    : p.kind === "letters"
      ? t("icon.lettersValue", { letters: p.letters })
      : p.kind === "emoji"
        ? t("icon.emojiValue", { emoji: p.emoji })
        : t("icon.photoValue");
}
export function shapeLabel(t: BrandingTranslator, s: ShapeOption) {
  return [
    iconShapeLabel(t, s.shape),
    s.finish !== "plain" && iconFinishLabel(t, s.finish),
    s.pattern !== "none" && t(`iconPattern.${s.pattern}`),
    s.gradient && t("icon.fade"),
  ]
    .filter(Boolean)
    .join(" · ");
}
export function colourLabel(t: BrandingTranslator, o: ColourOption) {
  return o.id === "title" ? t("icon.colours.title") : o.id === "title-dark" ? t("icon.colours.titleDark") : paletteLabel(t, o.name!);
}
const icon = (d: Design, theme: Theme, size?: number) => (
  <Art d={d} kind="icon" theme={theme} className="i-art">
    {null}
  </Art>
);

/** The Icon studio's rows: Picture, Shape, Colours. Same row, gallery, shuffle and keep tick as the title's. */
export function useIconRows(
  props: CreativeProps & { locks: IconLocks; setLocks: (l: IconLocks) => void },
): { rows: RowSpec[]; commit: (key: string, d: Design, byHand: boolean) => void; shuffle: (locks: IconLocks) => Design } {
  const t = useBrandingTranslations();
  const { d, theme, onChange, locks, setLocks } = props;
  const deck = pictureDeck(d);
  const current = pictureOf(d);
  const shapes = shapeOptions;
  const colours = colourOptions(d);
  const at = (key: Part) =>
    key === "picture" ? deck.findIndex((p) => pictureId(p) === pictureId(current)) : key === "shape" ? shapeIndex(d) : colourIndex(d);
  const count = (key: Part) => (key === "picture" ? deck.length : key === "shape" ? shapes.length : colours.length);
  const apply = (key: Part, i: number) =>
    key === "picture" ? withPicture(d, deck[i]) : key === "shape" ? withShape(d, shapes[i]) : withColours(d, colours[i]);
  function change(key: Part, next: Design, byHand = false) {
    setLocks({ ...locks, [key]: key === "picture" && byHand });
    onChange(next);
  }
  function cycle(key: Part, delta: number) {
    const n = count(key);
    const i = at(key);
    change(key, apply(key, i < 0 ? (delta > 0 ? 0 : n - 1) : (i + delta + n) % n));
  }
  const value = (key: Part) =>
    key === "picture"
      ? pictureLabel(t, current)
      : key === "shape"
        ? at("shape") >= 0
          ? shapeLabel(t, shapes[at("shape")])
          : t("common.custom")
        : at("colour") >= 0
          ? colourLabel(t, colours[at("colour")])
          : t("common.custom");
  // The picture on its own background, in a plain square (not the chosen shape: that is the Shape row's): a bare
  // picture in its foreground colour vanished on a tile of the same lightness (a dark letter in dark mode).
  const pictureOnly: Design = {
    ...d, icon: { ...d.icon, transparent: false, shape: "square", finish: "plain", pattern: "none", match: true },
  };
  const rows: RowSpec[] = parts.map((key) => ({
    key,
    text: {
      label: t(`icon.${key}.label`),
      random: t(`icon.${key}.random`),
      untick: t(`icon.${key}.untick`),
      previous: t(`icon.${key}.previous`),
      choose: t(`icon.${key}.choose`),
      browse: t(`icon.${key}.browse`),
      next: t(`icon.${key}.next`),
      unlock: t(`icon.${key}.unlock`),
      done: t(`icon.${key}.done`),
      kept: t(`icon.${key}.kept`),
      keep: t(`icon.${key}.keep`),
      dialog: t(`icon.${key}.dialog`),
    },
    locked: locks[key],
    value: value(key),
    visual:
      key === "colour" ? (
        <span className="t-swatch-stack">
          {[d.icon.background, d.icon.foreground, d.icon.backgroundDark].map((c, i) => (
            <i key={i} style={{ background: c }} />
          ))}
        </span>
      ) : (
        <Art d={key === "picture" ? pictureOnly : d} kind="icon" theme={theme} className="i-row-art" />
      ),
    onCycle: (delta) => cycle(key, delta),
    onShuffle: () =>
      onChange(shuffleIcon(d, { picture: key !== "picture", shape: key !== "shape", colour: key !== "colour" })),
    onKeep: () => setLocks({ ...locks, [key]: !locks[key] }),
    gallery: (ctx) =>
      key === "picture" ? (
        <PictureGallery ctx={ctx} d={d} theme={theme} />
      ) : (
        <TileGrid
          ctx={ctx}
          className="i-tiles"
          pageSize={key === "shape" ? 12 : 12}
          pressedId={key === "shape" ? shapes[at("shape")]?.id : colours[at("colour")]?.id}
          emptyText={t("title.noMatches")}
          tiles={(key === "shape" ? shapes : colours).map((o, i) => {
            const design = apply(key, i);
            return {
              id: o.id,
              label: key === "shape" ? shapeLabel(t, o as ShapeOption) : colourLabel(t, o as ColourOption),
              design,
              visual: icon(design, theme),
            };
          })}
        />
      ),
  }));
  return {
    rows,
    commit: (key, next, byHand) => change(key as Part, next, byHand),
    shuffle: (l) => shuffleIcon(d, l),
  };
}

/** One library for the picture: symbols (with search), letters, emoji or your own photo. */
function PictureGallery({ ctx, d, theme }: { ctx: GalleryContext; d: Design; theme: Theme }) {
  const t = useBrandingTranslations();
  const own = pictureOf(d);
  const [source, setSource] = useState<"symbols" | "letters" | "emoji" | "photo">(
    own.kind === "symbol" ? "symbols" : own.kind === "photo" ? "photo" : own.kind,
  );
  const [query, setQuery] = useState("");
  const [group, setGroup] = useState("name");
  const [letters, setLetters] = useState(own.kind === "letters" ? own.letters : initials(d.name));
  const [emoji, setEmoji] = useState(own.kind === "emoji" ? own.emoji : "");
  const [uploadError, setUploadError] = useState<ImageReadErrorCode | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const all = Object.keys(icons);
  const groups: [string, string][] = [
    ["name", t("icon.forName", { name: d.name })],
    ...Object.keys(symbolGroups).map((g) => [g, categoryLabel(t, g)] as [string, string]),
    ["all", categoryLabel(t, "all")],
  ];
  const symbols = query.trim()
    ? all.filter((s) => searchable(`${symbolLabel(t, s)} ${s.replaceAll("-", " ")}`).includes(searchable(query.trim())))
    : group === "name"
      ? nameSymbols(d.name)
      : group === "all"
        ? all
        : symbolGroups[group].filter((s) => s in icons);
  const tile = (p: Picture) => {
    const design = withPicture(d, p);
    return { id: pictureId(p), label: pictureLabel(t, p), design, visual: icon(design, theme), showLabel: false };
  };
  const tabs = [
    ["symbols", t("icon.source.symbols")],
    ["letters", t("icon.source.letters")],
    ["emoji", t("icon.source.emoji")],
    ["photo", t("icon.source.photo")],
  ] as const;
  const useLetters = () => letters.trim() && ctx.commit(withPicture(d, { kind: "letters", letters: letters.trim() }), true);
  const useEmoji = () => emoji.trim() && ctx.commit(withPicture(d, { kind: "emoji", emoji: emoji.trim() }), true);
  return (
    <div className="i-picture">
      <div className="i-sources" role="group" aria-label={t("icon.sources")}>
        {tabs.map(([id, label]) => (
          <button type="button" key={id} aria-pressed={source === id} onClick={() => setSource(id)}>
            {label}
          </button>
        ))}
      </div>
      {source === "symbols" && (
        <TileGrid
          key={group + (query ? "q" : "")}
          ctx={ctx}
          byHand
          className="i-tiles i-symbols"
          pageSize={24}
          query={query}
          onQuery={setQuery}
          searchPlaceholder={t("mark.search", { count: all.length })}
          emptyText={t("mark.empty")}
          pressedId={pictureId(own)}
          before={
            <div className="i-chips" role="group" aria-label={t("mark.category")}>
              {groups.map(([id, label]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={!query && group === id}
                  onClick={() => {
                    setGroup(id);
                    setQuery("");
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          }
          tiles={symbols.map((symbol) => tile({ kind: "symbol", symbol }))}
        />
      )}
      {source === "letters" && (
        <div className="i-entry">
          <div className="i-entry-row">
            <label className="w-name">
              <span>{t("icon.letters.label")}</span>
              <input
                value={letters}
                maxLength={6}
                aria-describedby={hintId}
                onChange={(e) => {
                  setLetters(e.target.value);
                  if (e.target.value.trim()) ctx.preview(withPicture(d, { kind: "letters", letters: e.target.value.trim() }));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") useLetters();
                }}
              />
            </label>
            <button type="button" className="t-next" disabled={!letters.trim()} onClick={useLetters}>
              {t("icon.letters.use")}
            </button>
          </div>
          <small id={hintId}>{t("icon.letters.hint")}</small>
          <h4>{t("icon.letters.ideas")}</h4>
          <TileGrid
            ctx={ctx}
            byHand
            className="i-tiles i-few"
            pageSize={12}
            emptyText=""
            pressedId={pictureId(own)}
            tiles={letterIdeas(d.name).map((l) => tile({ kind: "letters", letters: l }))}
          />
        </div>
      )}
      {source === "emoji" && (
        <div className="i-entry">
          <TileGrid
            ctx={ctx}
            byHand
            className="i-tiles i-symbols"
            pageSize={24}
            emptyText=""
            pressedId={pictureId(own)}
            tiles={emojiChoices.map((e) => tile({ kind: "emoji", emoji: e }))}
          />
          <div className="i-entry-row">
            <label className="w-name">
              <span>{t("icon.emoji.own")}</span>
              <input
                value={emoji}
                maxLength={32}
                onChange={(e) => {
                  setEmoji(e.target.value);
                  if (e.target.value.trim()) ctx.preview(withPicture(d, { kind: "emoji", emoji: e.target.value.trim() }));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") useEmoji();
                }}
              />
            </label>
            <button type="button" className="t-next" disabled={!emoji.trim()} onClick={useEmoji}>
              {t("icon.emoji.use")}
            </button>
          </div>
        </div>
      )}
      {source === "photo" && (
        <div className="i-entry i-photo">
          {d.icon.image && (
            <button
              type="button"
              data-tile=""
              className="t-option i-photo-tile"
              aria-pressed={own.kind === "photo"}
              aria-label={t("common.use", { label: t("icon.photoValue") })}
              onClick={() => ctx.commit(withPicture(d, { kind: "photo", image: d.icon.image }), true)}
            >
              {icon(withPicture(d, { kind: "photo", image: d.icon.image }), theme)}
            </button>
          )}
          <div>
            <p>{t("icon.photo.intro")}</p>
            {uploadError && <p role="alert" className="i-error">{t(uploadError)}</p>}
            <button type="button" className="t-surprise" onClick={() => file.current?.click()}>
              {t(d.icon.image ? "icon.photo.another" : "icon.photo.choose")}
            </button>
            <small>{t("icon.photo.hint")}</small>
          </div>
          <input
            ref={file}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setUploadError(null);
              try {
                ctx.commit(withPicture(d, { kind: "photo", image: await readImage(f) }), true);
              } catch (error) {
                setUploadError(error instanceof ImageReadError ? error.code : "upload.readError");
              }
              e.target.value = "";
            }}
          />
        </div>
      )}
    </div>
  );
}

/** About eight finished icons made from the name and the title, to pick in one tap. */
export function MadeFor({
  d,
  theme,
  onPick,
  onPreview,
}: {
  d: Design;
  theme: Theme;
  onPick: (d: Design) => void;
  onPreview: (d: Design | null) => void;
}) {
  const t = useBrandingTranslations();
  const ideas = madeFor(d);
  const headingId = useId();
  const same = (a: Design) => JSON.stringify(a.icon) === JSON.stringify(d.icon);
  return (
    <section className="i-madefor" aria-labelledby={headingId}>
      <div>
        <h3 id={headingId}>{t("icon.madeFor", { name: d.name })}</h3>
        <small>{t("icon.madeForHint")}</small>
      </div>
      <div className="i-ideas" onMouseLeave={() => onPreview(null)}>
        {ideas.map((idea, i) => {
          const p = pictureOf(idea);
          const s = shapeOptions[shapeIndex(idea)];
          const c = colourOptions(idea)[colourIndex(idea)];
          return (
            <button
              type="button"
              key={i}
              className="i-idea"
              aria-pressed={same(idea)}
              aria-label={t("icon.idea", {
                picture: pictureLabel(t, p),
                shape: s ? shapeLabel(t, s) : t("common.custom"),
                colours: c ? colourLabel(t, c) : t("common.custom"),
              })}
              onMouseEnter={() => onPreview(idea)}
              onFocus={() => onPreview(idea)}
              onBlur={() => onPreview(null)}
              onClick={() => {
                onPreview(null);
                onPick(idea);
              }}
            >
              {icon(idea, theme)}
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Where the icon lives, at its real size: browser tabs (light and dark), the top bar, a phone home screen. */
export function IconPlaces({ d, theme }: { d: Design; theme: Theme }) {
  const t = useBrandingTranslations();
  const headingId = useId();
  const at = (size: number, th: Theme = theme) => (
    <span className="i-at" style={{ width: size, height: size }}>
      <Artwork design={d} theme={th} view="icon" />
    </span>
  );
  return (
    <section className="i-places" aria-labelledby={headingId}>
      <h3 id={headingId}>{t("icon.places")}</h3>
      {(["light", "dark"] as const).map((th) => (
        <figure key={th} className="i-place">
          <figcaption>{t(th === "light" ? "icon.place.tabLight" : "icon.place.tabDark")}</figcaption>
          <div className={`i-tabs i-tabs-${th}`}>
            <span className="i-tab i-tab-on">
              {at(16, th)}
              <span className="i-tab-name">{d.name}</span>
              <X size={12} aria-hidden="true" />
            </span>
            <span className="i-tab">
              <span className="i-ghost" style={{ width: 16, height: 16 }} />
              <span className="i-tab-name">{t("icon.place.newTab")}</span>
            </span>
          </div>
        </figure>
      ))}
      <figure className="i-place">
        <figcaption>{t("icon.place.topBar")}</figcaption>
        <div className="i-topbar" style={{ background: d[theme].surface, color: d[theme].ink } as CSSProperties} data-theme={theme}>
          {at(28)}
          <span className="i-topbar-title">
            <Artwork design={d} theme={theme} view="title" compact />
          </span>
          <span className="i-spacer" />
          <span className="i-ghost i-pill" />
          <span className="i-ghost i-round" />
        </div>
      </figure>
      <figure className="i-place">
        <figcaption>{t("icon.place.home")}</figcaption>
        <div className={`i-home i-home-${theme}`}>
          {[t("icon.place.photos"), null, t("icon.place.notes"), t("icon.place.music")].map((label, i) => (
            <span className="i-app" key={i}>
              {label === null ? at(56) : <span className="i-ghost" style={{ width: 56, height: 56 }} />}
              <small>{label ?? d.name}</small>
            </span>
          ))}
        </div>
      </figure>
      <figure className="i-place">
        <figcaption>{t("icon.place.sizes")}</figcaption>
        <div className="i-sizes">
          {[16, 32, 48].map((size) => (
            <span key={size}>
              {at(size)}
              <small>{t("studio.previewSize", { size })}</small>
            </span>
          ))}
        </div>
      </figure>
    </section>
  );
}

/** The Icon studio, on the title step's pattern: big preview, light/dark, three rows, Shuffle, the same keep tick. */
export default function IconStudio(
  props: CreativeProps & { onContinue?: () => void; locks?: IconLocks; onLocks?: (l: IconLocks) => void },
) {
  const t = useBrandingTranslations();
  const { d, theme, onChange, onTheme } = props;
  const [ownLocks, setOwnLocks] = useState<IconLocks>({ picture: false, shape: false, colour: false });
  const locks = props.locks ?? ownLocks;
  const setLocks = props.onLocks ?? setOwnLocks;
  const [preview, setPreview] = useState<Design | null>(null);
  const screen = useRef<HTMLDivElement>(null);
  const { rows, commit, shuffle } = useIconRows({ ...props, locks, setLocks });
  const shown = preview ?? d;
  const allKept = Object.values(locks).every(Boolean);
  return (
    <div className="i-layout">
      <div className="t-builder w-builder i-builder" data-builder="icon-rows">
        <header className="t-heading">
          <h2>{t("icon.heading")}</h2>
          <p className="i-intro">{t("icon.intro")}</p>
        </header>
        <MadeFor d={d} theme={theme} onPick={onChange} onPreview={setPreview} />
        <div className="t-screen i-screen" ref={screen} data-gallery-safe="" style={{ background: shown[theme].surface }}>
          <button
            type="button"
            className="t-theme"
            onClick={onTheme}
            aria-label={t(theme === "light" ? "title.previewDark" : "title.previewLight")}
            title={t(theme === "light" ? "title.previewDark" : "title.previewLight")}
          >
            {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
          </button>
          <Art d={shown} kind="icon" theme={theme} />
        </div>
        <RowGroup rows={rows} onPreview={setPreview} onCommit={commit} previewRef={screen} />
        <footer className="t-actions">
          <div>
            <button type="button" className="t-surprise" onClick={() => onChange(shuffle(locks))} disabled={allKept}>
              <Shuffle size={18} />
              {t("icon.shuffle")}
            </button>
            <small>{t(allKept ? "icon.allKept" : "icon.keepHint")}</small>
          </div>
          {props.onContinue && (
            <button type="button" className="t-next" onClick={props.onContinue}>
              {t("icon.next")}
            </button>
          )}
        </footer>
      </div>
      <aside className="i-aside" data-gallery-safe="">
        <IconPlaces d={shown} theme={theme} />
      </aside>
    </div>
  );
}
