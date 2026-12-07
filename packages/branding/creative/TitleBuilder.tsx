import { useRef, useState } from "react";
import { ArrowRight, Moon, Sun, Shuffle, Sparkles } from "lucide-react";
import { compatibleFonts, palettes, type Design } from "../lib/design";
import { Art, NameField, type CreativeProps } from "./shared";
import { renameDesign } from "./icon-options";
import { paint, type Locks } from "./data";
import { useBrandingTranslations } from "../locale";
import { paletteLabel } from "../labels";
import {
  applyTitleStyle,
  paletteIndex,
  randomName,
  shuffleTitle,
  styleIndex,
  titleStyles,
} from "./starter";
import { RowGroup, TileGrid, type RowSpec } from "./Rows";

type Part = keyof Locks;
const parts: Part[] = ["identity", "colour", "finish"];

/** The title's three rows (Font, Colour, Style), shared by the title step and the one-screen studio. */
export function useTitleRows(
  props: CreativeProps & { locks: Locks; setLocks: (l: Locks) => void },
): { rows: RowSpec[]; commit: (key: string, d: Design) => void; shuffle: (locks: Locks) => Design } {
  const t = useBrandingTranslations();
  const { d, theme, onChange, locks, setLocks } = props;
  const fonts = compatibleFonts(d.uppercase ? d.name.toUpperCase() : d.name);
  const options = (key: Part) =>
    key === "identity"
      ? fonts.map(([id, label]) => ({ id, label, design: { ...d, font: id } as Design }))
      : key === "colour"
        ? palettes.map((p, i) => ({
            id: String(i),
            label: paletteLabel(t, p[0]),
            design: paint(d, "title", p),
          }))
        : titleStyles.map((s, i) => ({
            id: s.id,
            label: t(s.labelKey),
            design: applyTitleStyle(d, i),
          }));
  const selected = (key: Part) =>
    key === "identity"
      ? fonts.findIndex(([id]) => id === d.font)
      : key === "colour"
        ? paletteIndex(d)
        : styleIndex(d);
  const label = (key: Part) =>
    options(key)[selected(key)]?.label ??
    t(key === "identity" ? "font.noneSingle" : "common.custom");
  function change(key: Part, next: Design) {
    setLocks({ ...locks, [key]: false });
    onChange(next);
  }
  function cycle(key: Part, delta: number) {
    const choices = options(key);
    if (!choices.length) return;
    const i = selected(key);
    change(
      key,
      choices[
        i < 0
          ? delta > 0
            ? 0
            : choices.length - 1
          : (i + delta + choices.length) % choices.length
      ].design,
    );
  }
  const rows: RowSpec[] = parts.map((key) => ({
    key,
    text: {
      label: t(`title.${key}.label`),
      random: t(`title.${key}.random`),
      untick: t(`title.${key}.untick`),
      previous: t(`title.${key}.previous`),
      choose: t(`title.${key}.choose`),
      browse: t(`title.${key}.browse`),
      next: t(`title.${key}.next`),
      unlock: t(`title.${key}.unlock`),
      done: t(`title.${key}.done`),
      kept: t(`title.${key}.kept`),
      keep: t(`title.${key}.keep`),
      dialog: t(`title.${key}.dialog`),
    },
    locked: locks[key],
    disabled: !options(key).length,
    value: label(key),
    visual:
      key === "colour" ? (
        <span className="t-swatch-stack">
          {[d.light.ink, d.light.secondary, d.dark.ink].map((c, i) => (
            <i key={i} style={{ background: c }} />
          ))}
        </span>
      ) : (
        <Art
          d={
            key === "identity"
              ? // The Font row shows the name itself in that font.
                { ...d, effect: "flat", shape: "straight", outline: 0 }
              : d
          }
          kind="title"
          theme={theme}
        />
      ),
    onCycle: (delta) => cycle(key, delta),
    onShuffle: () =>
      onChange(
        shuffleTitle(d, {
          identity: key !== "identity",
          colour: key !== "colour",
          finish: key !== "finish",
        }),
      ),
    onKeep: () => setLocks({ ...locks, [key]: !locks[key] }),
    gallery: (ctx) => (
      <TileGrid
        ctx={ctx}
        pageSize={12}
        pressedId={options(key)[selected(key)]?.id}
        searchPlaceholder={t(key === "identity" ? "title.findFont" : "title.findLook")}
        emptyText={t(key === "identity" && !fonts.length ? "title.noFont" : "title.noMatches")}
        tiles={options(key).map((o) => ({
          ...o,
          visual: <Art d={o.design} kind="title" theme={theme} />,
        }))}
      />
    ),
  }));
  return {
    rows,
    commit: (key, next) => change(key as Part, next),
    shuffle: (l) => shuffleTitle(d, l),
  };
}

export default function TitleBuilder(props: CreativeProps & { onNameTyped?: () => void }) {
  const t = useBrandingTranslations();
  const { d, theme, onChange, onTheme, onNext, subject = "setup" } = props;
  const [localLocks, setLocalLocks] = useState<Locks>({
    identity: false,
    colour: false,
    finish: false,
  });
  const locks = props.titleLocks ?? localLocks;
  const setLocks = props.onTitleLocks ?? setLocalLocks;
  // What the gallery shows in the big preview while choosing; null shows the current title.
  const [preview, setPreview] = useState<Design | null>(null);
  const screen = useRef<HTMLDivElement>(null);
  const { rows, commit, shuffle } = useTitleRows({ ...props, locks, setLocks });
  const shown = preview ?? d;
  function randomise() {
    onChange(shuffle(locks));
  }
  const allDone = Object.values(locks).every(Boolean);
  return (
    <div className="t-builder w-builder" data-builder="title-remix">
      <header className="t-heading">
        {subject === "setup" && <span className="w-kicker">{t("title.kicker")}</span>}
        <h2>{subject === "setup" ? t("title.heading") : t(`title.${subject}.heading`)}</h2>
      </header>
      <div className="t-name-row">
        <NameField
          {...props}
          onChange={(next) => {
            props.onNameTyped?.();
            onChange(next);
          }}
          label={subject === "setup" ? t("title.nameLabel") : t(`title.${subject}.nameLabel`)}
        />
        <button
          type="button"
          className="t-icon"
          aria-label={t("title.suggest")}
          title={t("title.tryName")}
          onClick={() => onChange(renameDesign(d, randomName(d.name)))}
        >
          <Shuffle size={19} />
        </button>
      </div>
      {subject === "setup" && <p className="t-reassurance">{t("title.reassurance")}</p>}
      <div className="t-screen" ref={screen} data-gallery-safe="" style={{ background: shown[theme].surface }}>
        <button
          type="button"
          className="t-theme"
          onClick={onTheme}
          aria-label={t(theme === "light" ? "title.previewDark" : "title.previewLight")}
          title={t(theme === "light" ? "title.previewDark" : "title.previewLight")}
        >
          {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
        </button>
        <Art d={shown} kind="title" theme={theme} />
      </div>
      <RowGroup rows={rows} onPreview={setPreview} onCommit={(key, next) => commit(key, next)} previewRef={screen} />
      <footer className="t-actions">
        <div>
          <button type="button" className="t-surprise" onClick={randomise} disabled={allDone}>
            <Sparkles size={18} />
            {t("title.surprise")}
          </button>
          <small>{t(allDone ? "title.allKept" : "title.keepHint")}</small>
        </div>
        <button type="button" className="t-next" onClick={onNext}>
          {t("title.next")}
          <ArrowRight size={19} />
        </button>
      </footer>
    </div>
  );
}
