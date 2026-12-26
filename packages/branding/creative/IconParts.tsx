import { useId, useRef, useState } from "react";
import icons from "../lib/icons.json";
import type { Design, Theme } from "../lib/design";
import { emojiChoices, symbolGroups } from "../lib/icon-styles";
import { ImageReadError, readImage, type ImageReadErrorCode } from "../lib/image";
import { useBrandingTranslations } from "../locale";
import type { BrandingTranslator } from "../messages";
import { categoryLabel, iconFinishLabel, iconShapeLabel, paletteLabel, symbolLabel } from "../labels";
import { Sheet } from "../Sheet";
import { Art } from "./shared";
import { TileGrid, type GalleryContext } from "./Rows";
import {
  colourIndex,
  colourOptions,
  letterIdeas,
  nameSymbols,
  pictureId,
  pictureOf,
  shapeIndex,
  shapeOptions,
  withColours,
  withPicture,
  withShape,
  initials,
  type ColourOption,
  type Picture,
  type ShapeOption,
} from "./icon-options";

const parts = ["picture", "shape", "colour"] as const;
const searchable = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

function pictureLabel(t: BrandingTranslator, p: Picture) {
  return p.kind === "symbol"
    ? symbolLabel(t, p.symbol)
    : p.kind === "letters"
      ? t("icon.lettersValue", { letters: p.letters })
      : p.kind === "emoji"
        ? t("icon.emojiValue", { emoji: p.emoji })
        : t("icon.photoValue");
}
function shapeLabel(t: BrandingTranslator, s: ShapeOption) {
  return [
    iconShapeLabel(t, s.shape),
    s.finish !== "plain" && iconFinishLabel(t, s.finish),
    s.pattern !== "none" && t(`iconPattern.${s.pattern}`),
    s.gradient && t("icon.fade"),
  ]
    .filter(Boolean)
    .join(" · ");
}
function colourLabel(t: BrandingTranslator, o: ColourOption) {
  return o.id === "title" ? t("icon.colours.title") : o.id === "title-dark" ? t("icon.colours.titleDark") : paletteLabel(t, o.name!);
}
/** What an icon looks like, in words. */
export function iconLabel(t: BrandingTranslator, d: Design) {
  const shape = shapeOptions[shapeIndex(d)];
  const colours = colourOptions(d)[colourIndex(d)];
  return t("icon.idea", {
    picture: pictureLabel(t, pictureOf(d)),
    shape: shape ? shapeLabel(t, shape) : t("common.custom"),
    colours: colours ? colourLabel(t, colours) : t("common.custom"),
  });
}
const icon = (d: Design, theme: Theme) => <Art d={d} kind="icon" theme={theme} className="i-art" />;


/** The icon put together by hand: its picture, shape and colours, seen on light and on dark. Nothing changes before
 * "Use this icon". */
export function IconParts({ design, theme, onUse, onCancel }: {
  design: Design; theme: Theme; onUse: (d: Design) => void; onCancel: () => void;
}) {
  const t = useBrandingTranslations();
  const [d, setD] = useState(design);
  const [part, setPart] = useState<(typeof parts)[number]>("picture");
  const ctx: GalleryContext = { sheet: false, preview: () => {}, pick: setD, commit: setD, pending: null };
  const options = part === "shape"
    ? shapeOptions.map((o) => ({ id: o.id, label: shapeLabel(t, o), design: withShape(d, o) }))
    : colourOptions(d).map((o) => ({ id: o.id, label: colourLabel(t, o), design: withColours(d, o) }));
  const pressed = part === "shape" ? shapeIndex(d) : colourIndex(d);
  return (
    <Sheet
      title={t("icon.byHand")}
      tall
      onClose={onCancel}
      footer={<>
        <button type="button" className="ye-sheet-quiet" onClick={onCancel}>{t("icon.cancel")}</button>
        <button type="button" className="ye-sheet-primary" onClick={() => onUse(d)}>{t("icon.use")}</button>
      </>}
    >
      <div className="i-parts-top">
        <div className="i-both">
          {(["light", "dark"] as const).map((side) => (
            <span key={side} data-side={side} style={{ background: d[side].surface }}>{icon(d, side)}</span>
          ))}
        </div>
        <div className="i-segments" role="group" aria-label={t("icon.parts")}>
          {parts.map((key) => (
            <button type="button" key={key} aria-pressed={part === key} onClick={() => setPart(key)}>{t(`icon.${key}.label`)}</button>
          ))}
        </div>
      </div>
      {part === "picture" ? <PictureGallery ctx={ctx} d={d} theme={theme} onPhoto={(image) => setD((now) => withPicture(now, { kind: "photo", image }))} /> : (
        <TileGrid
          key={part}
          ctx={ctx}
          className="i-tiles"
          pageSize={12}
          pressedId={options[pressed]?.id}
          emptyText={t("title.noMatches")}
          tiles={options.map((o) => ({ ...o, visual: icon(o.design, theme) }))}
        />
      )}
    </Sheet>
  );
}

/** The library of pictures: symbols (with search), letters, emoji or your own photo. Typed letters and emoji are on the
 * icon as you type. A photo takes a moment to read: it goes on the icon as it is by then. */
function PictureGallery({ ctx, d, theme, onPhoto }: { ctx: GalleryContext; d: Design; theme: Theme; onPhoto: (image: string) => void }) {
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
                  if (e.target.value.trim()) ctx.commit(withPicture(d, { kind: "letters", letters: e.target.value.trim() }));
                }}
              />
            </label>
          </div>
          <small id={hintId}>{t("icon.letters.hint")}</small>
          <h4>{t("icon.letters.ideas")}</h4>
          <TileGrid
            ctx={ctx}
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
                  if (e.target.value.trim()) ctx.commit(withPicture(d, { kind: "emoji", emoji: e.target.value.trim() }));
                }}
              />
            </label>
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
              onClick={() => ctx.commit(withPicture(d, { kind: "photo", image: d.icon.image }))}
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
                onPhoto(await readImage(f));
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
