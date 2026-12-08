import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, ChevronLeft, ChevronRight, Search, Shuffle, X } from "lucide-react";
import type { Design } from "../lib/design";
import { useBrandingTranslations } from "../locale";

/** Phones get the gallery as a bottom sheet; wider screens get a panel anchored under its row. */
const sheetQuery = "(max-width: 699px)";
export function useSheet() {
  const [sheet, setSheet] = useState(
    () => typeof matchMedia !== "undefined" && matchMedia(sheetQuery).matches,
  );
  useEffect(() => {
    const m = matchMedia(sheetQuery);
    const on = () => setSheet(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return sheet;
}

export type RowText = {
  label: string;
  random: string;
  untick: string;
  previous: string;
  choose: string;
  browse: string;
  next: string;
  unlock: string;
  done: string;
  kept: string;
  keep: string;
  dialog: string;
};
/** What a gallery needs from its row: live preview, a pick, and closing. */
export type GalleryContext = {
  sheet: boolean;
  /** The design shown in the big preview while choosing (hover or focus); null shows the current one. */
  preview: (d: Design | null) => void;
  /** Desktop: commit and close. Phone: select it (the preview above shows it); Done commits. */
  pick: (d: Design, byHand?: boolean) => void;
  /** Commit straight away, on every screen (typed letters, an uploaded photo). */
  commit: (d: Design, byHand?: boolean) => void;
  pending: Design | null;
};
export type RowSpec = {
  key: string;
  text: RowText;
  locked: boolean;
  disabled?: boolean;
  value: string;
  visual: ReactNode;
  onCycle: (delta: number) => void;
  onShuffle: () => void;
  onKeep: () => void;
  gallery: (ctx: GalleryContext) => ReactNode;
};

/**
 * Title Studio's rows (‹ choice ›, shuffle, keep tick) with the gallery opening next to the row it changes:
 * a panel under the rows with an arrow to its row, or a half-height bottom sheet on phones.
 * The big preview stays visible and shows what you hover or step to; a click commits;
 * Esc or clicking away puts back what was there before.
 */
export function RowGroup({
  rows,
  onPreview,
  onCommit,
  previewRef,
  className = "",
}: {
  rows: RowSpec[];
  onPreview: (d: Design | null) => void;
  onCommit: (key: string, d: Design, byHand: boolean) => void;
  previewRef?: React.RefObject<HTMLElement | null>;
  className?: string;
}) {
  const t = useBrandingTranslations();
  const sheet = useSheet();
  const [open, setOpen] = useState<string | null>(null);
  const [pending, setPending] = useState<Design | null>(null);
  const [arrow, setArrow] = useState(0);
  const groupRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});
  const panelId = useId();
  const headingId = useId();
  const spec = rows.find((r) => r.key === open);

  function close(focus = true) {
    const was = open;
    onPreview(null);
    setPending(null);
    setOpen(null);
    if (focus && was) buttons.current[was]?.focus({ preventScroll: true });
  }
  function commit(d: Design, byHand = false) {
    if (open) onCommit(open, d, byHand);
    close();
  }
  function toggle(key: string) {
    if (open === key) return close();
    onPreview(null);
    setPending(null);
    setOpen(key);
  }
  // The arrow points at the open row.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const row = buttons.current[open]?.closest(".t-ingredient");
      const box = groupRef.current?.getBoundingClientRect();
      const r = row?.getBoundingClientRect();
      if (box && r) setArrow(r.left - box.left + r.width / 2);
    };
    place();
    addEventListener("resize", place);
    return () => removeEventListener("resize", place);
  }, [open, sheet]);
  // Keep the preview, the row and the gallery in view together.
  useEffect(() => {
    if (!open) return;
    const preview = previewRef?.current?.getBoundingClientRect();
    const panel = panelRef.current?.getBoundingClientRect();
    if (!panel) return;
    const behavior: ScrollBehavior = matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    // A preview that sticks to the top of the window stays in view however far the page scrolls.
    const pinned = (() => {
      for (let el: Element | null = previewRef?.current ?? null; el && el !== document.body; el = el.parentElement)
        if (/sticky|fixed/.test(getComputedStyle(el).position)) return true;
      return false;
    })();
    const row = buttons.current[open]?.closest(".t-ingredient")?.getBoundingClientRect();
    if (sheet) {
      // The sheet names its row; what matters is the preview, brought to the top just above the sheet.
      if (preview) window.scrollBy({ top: preview.top - 8, behavior });
    } else if (panel.bottom > innerHeight - 8) {
      const side = !!row && !!preview && (row.left >= preview.right || row.right <= preview.left);
      const room = pinned && row && preview ? row.top - (side ? 0 : preview.bottom) - 12 : preview ? Math.max(0, preview.top - 12) : panel.top;
      window.scrollBy({ top: Math.min(panel.bottom - innerHeight + 16, Math.max(0, room)), behavior });
    }
    const first =
      panelRef.current?.querySelector<HTMLElement>('[data-tile][aria-pressed="true"]') ??
      panelRef.current?.querySelector<HTMLElement>("[data-tile], input, button");
    first?.focus({ preventScroll: true });
  }, [open]);
  // Esc and clicking away put back what was there before.
  useEffect(() => {
    if (!open) return;
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    // On the click, not the press: the panel under the rows takes room, and closing it on the press moved what was
    // pressed (Next under an open gallery) away before the release, so that click was lost. Capture: the click that
    // opened the gallery has passed the document by the time this listener is added.
    const away = (e: MouseEvent) => {
      const target = e.target as Element;
      if (panelRef.current?.contains(target)) return;
      if (!sheet && rowsRef.current?.contains(target)) return;
      if (target.closest?.("[data-gallery-safe]")) return;
      close(false);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("click", away, true);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("click", away, true);
    };
  });
  // Before the scroll below: the open sheet adds room at the end of the page, so the page can scroll far enough to
  // bring the preview to the top, just above the sheet.
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("t-sheet-open", !!open && sheet);
    return () => document.documentElement.classList.remove("t-sheet-open");
  }, [open, sheet]);

  const ctx: GalleryContext = {
    sheet,
    preview: (d) => onPreview(d ?? pending),
    pick: (d, byHand) => {
      if (sheet) {
        setPending(d);
        onPreview(d);
      } else commit(d, byHand);
    },
    commit,
    pending,
  };
  return (
    <div className={`t-rowgroup ${className}`} ref={groupRef}>
      <div className="t-ingredients" ref={rowsRef}>
        {rows.map((r) => (
          <section className="t-ingredient" data-part={r.key} data-open={open === r.key || undefined} key={r.key}>
            <header>
              <span>{r.text.label}</span>
              <button
                type="button"
                className="t-icon t-random"
                disabled={r.locked || r.disabled}
                aria-label={r.text.random}
                title={r.locked ? r.text.untick : r.text.random}
                onClick={r.onShuffle}
              >
                <Shuffle size={16} />
              </button>
            </header>
            <div className="t-choice-row">
              <button type="button" className="t-cycle" aria-label={r.text.previous} disabled={r.disabled} onClick={() => r.onCycle(-1)}>
                <ChevronLeft size={19} />
              </button>
              <button
                type="button"
                ref={(el) => {
                  buttons.current[r.key] = el;
                }}
                className="t-choice"
                aria-label={r.text.choose}
                aria-haspopup="dialog"
                aria-expanded={open === r.key}
                aria-controls={open === r.key ? panelId : undefined}
                onClick={() => toggle(r.key)}
                onKeyDown={(e) => {
                  if (r.disabled) return;
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    r.onCycle(e.key === "ArrowLeft" ? -1 : 1);
                  }
                }}
              >
                {r.visual}
                <strong>{r.value}</strong>
                <small>{r.text.browse}</small>
              </button>
              <button type="button" className="t-cycle" aria-label={r.text.next} disabled={r.disabled} onClick={() => r.onCycle(1)}>
                <ChevronRight size={19} />
              </button>
            </div>
            <button
              type="button"
              className="t-done"
              aria-label={r.locked ? r.text.unlock : r.text.done}
              title={r.locked ? r.text.kept : r.text.keep}
              aria-pressed={r.locked}
              onClick={r.onKeep}
            >
              <Check size={19} />
            </button>
          </section>
        ))}
      </div>
      {spec && sheet && <div className="t-sheet-shade" aria-hidden="true" />}
      {spec && (
        <div
          ref={panelRef}
          id={panelId}
          className={sheet ? "t-gallery t-sheet" : "t-gallery t-panel"}
          role="dialog"
          aria-labelledby={headingId}
          style={{ "--arrow-x": `${arrow}px` } as CSSProperties}
        >
          {sheet && <span className="t-grabber" aria-hidden="true" />}
          <div className="t-gallery-heading">
            <h3 id={headingId}>{spec.text.dialog}</h3>
            <button type="button" className="t-icon t-gallery-close" aria-label={t("gallery.close")} title={t("gallery.close")} onClick={() => close()}>
              <X size={19} />
            </button>
          </div>
          <div className="t-gallery-body">{spec.gallery(ctx)}</div>
          {sheet && (
            <div className="t-sheet-footer">
              <button type="button" className="t-next" onClick={() => (pending ? commit(pending) : close())}>
                <Check size={17} />
                {t("gallery.done")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export type Tile = {
  id: string;
  label: string;
  design: Design;
  visual: ReactNode;
  showLabel?: boolean;
  search?: string;
};
const searchable = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** A searchable, paged grid of finished tiles; arrows move (and preview), Enter or a click picks. */
export function TileGrid({
  ctx,
  tiles,
  pressedId,
  pageSize,
  searchPlaceholder,
  emptyText,
  className = "",
  byHand = false,
  query: outerQuery,
  onQuery,
  before,
}: {
  ctx: GalleryContext;
  tiles: Tile[];
  pressedId?: string;
  pageSize: number;
  searchPlaceholder?: string;
  emptyText: string;
  className?: string;
  byHand?: boolean;
  /** Controlled search (the caller filters), e.g. for the symbol library. */
  query?: string;
  onQuery?: (q: string) => void;
  before?: ReactNode;
}) {
  const t = useBrandingTranslations();
  const [ownQuery, setOwnQuery] = useState("");
  const query = outerQuery ?? ownQuery;
  const filtered =
    onQuery || !query
      ? tiles
      : tiles.filter((o) => searchable(o.search ?? o.label).includes(searchable(query.trim())));
  const selectedAt = filtered.findIndex((o) => o.id === pressedId);
  const [page, setPage] = useState(() => (selectedAt > 0 ? Math.floor(selectedAt / pageSize) : 0));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const visible = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const grid = useRef<HTMLDivElement>(null);
  const [focusAt, setFocusAt] = useState<number | null>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  useEffect(() => {
    if (focusAt === null) return;
    grid.current?.querySelectorAll<HTMLElement>("[data-tile]")[focusAt]?.focus();
    setFocusAt(null);
  }, [focusAt, currentPage]);
  function move(e: KeyboardEvent<HTMLButtonElement>, i: number) {
    const columns = grid.current
      ? getComputedStyle(grid.current).gridTemplateColumns.split(" ").length
      : 1;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
    let to: number | undefined;
    if (step !== undefined) to = currentPage * pageSize + i + step;
    if (e.key === "Home") to = currentPage * pageSize;
    if (e.key === "End") to = Math.min(filtered.length, (currentPage + 1) * pageSize) - 1;
    if (e.key === "PageDown") to = Math.min(filtered.length - 1, (currentPage + 1) * pageSize);
    if (e.key === "PageUp") to = Math.max(0, (currentPage - 1) * pageSize);
    if (to === undefined) return;
    e.preventDefault();
    to = Math.max(0, Math.min(filtered.length - 1, to));
    const p = Math.floor(to / pageSize);
    setPage(p);
    setFocusAt(to - p * pageSize);
  }
  return (
    <div className={`t-tiles ${className}`}>
      <div className="t-gallery-bar">
        {before}
        {searchPlaceholder && (
          <label className="t-search">
            <Search size={17} />
            <input
              aria-label={t("title.search")}
              placeholder={searchPlaceholder}
              value={query}
              onChange={(e) => {
                (onQuery ?? setOwnQuery)(e.target.value);
                setPage(0);
              }}
            />
          </label>
        )}
        <div className="t-pages" role="group" aria-label={t("gallery.pages")}>
          <button type="button" aria-label={t("title.previousChoices")} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
            <ChevronLeft size={18} />
          </button>
          <span aria-live="polite">
            {filtered.length
              ? t("common.range", {
                  start: currentPage * pageSize + 1,
                  end: Math.min((currentPage + 1) * pageSize, filtered.length),
                  total: filtered.length,
                })
              : t("title.zeroChoices")}
          </span>
          <button type="button" aria-label={t("title.moreChoices")} disabled={currentPage >= pages - 1} onClick={() => setPage(currentPage + 1)}>
            <ChevronRight size={18} />
          </button>
        </div>
      </div>
      <div className="t-option-grid" ref={grid} onMouseLeave={() => !ctx.sheet && ctx.preview(null)}>
        {visible.map((o, i) => {
          const pressed = ctx.sheet && ctx.pending && pickedId ? o.id === pickedId : o.id === pressedId;
          return (
            <button
              type="button"
              key={o.id}
              data-tile=""
              className="t-option"
              title={o.showLabel ? undefined : o.label}
              aria-label={t("common.use", { label: o.label })}
              aria-pressed={pressed}
              onMouseEnter={() => !ctx.sheet && ctx.preview(o.design)}
              onFocus={() => ctx.preview(o.design)}
              onKeyDown={(e) => move(e, i)}
              onClick={() => {
                setPickedId(o.id);
                ctx.pick(o.design, byHand);
              }}
            >
              {o.visual}
              {o.showLabel !== false && (
                <span>
                  {o.label}
                  {pressed && <Check size={15} />}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {!filtered.length && <p className="t-empty">{emptyText}</p>}
    </div>
  );
}
