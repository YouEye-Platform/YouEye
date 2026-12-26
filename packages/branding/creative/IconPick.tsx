import { useRef, useState, type KeyboardEvent } from "react";
import { RefreshCw } from "lucide-react";
import type { Design, Theme } from "../lib/design";
import { useBrandingTranslations } from "../locale";
import { Art } from "./shared";
import { IconParts, iconLabel } from "./IconParts";
import { firstChoices, otherChoices, sameIcon, ICON_CHOICES } from "./icon-options";

/**
 * The icon, picked from eight side by side: the one the design has (first, picked), then some made for its name.
 * "Show others" keeps the picked one and brings seven new ones; "Choose myself" opens its picture, shape and colours.
 * The eight are held here, so picking one moves nothing, and opening the page changes nothing. A design that comes with
 * another icon than the picked one (the server's title taken instead) starts them again.
 */
export function IconPick({ d, theme, onChange }: { d: Design; theme: Theme; onChange: (d: Design) => void }) {
  const t = useBrandingTranslations();
  const [held, setHeld] = useState(() => ({ list: firstChoices(d), at: 0 }));
  const [byHand, setByHand] = useState(false);
  const [asked, setAsked] = useState({ times: 0, came: 0 });
  const group = useRef<HTMLDivElement>(null);

  if (!sameIcon(held.list[held.at], d)) setHeld({ list: firstChoices(d), at: 0 });

  function pick(at: number) {
    setHeld({ ...held, at });
    onChange({ ...d, icon: held.list[at].icon });
  }
  function move(e: KeyboardEvent, from: number) {
    const columns = getComputedStyle(e.currentTarget.parentElement!).gridTemplateColumns.split(" ").length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = (from + step + held.list.length) % held.list.length;
    pick(at);
    group.current?.querySelectorAll<HTMLElement>('[role="radio"]')[at]?.focus();
  }
  function others() {
    const [picked, ...fresh] = otherChoices(held.list[held.at], held.list);
    // An uploaded photo can't be brought back by chance: it stays, next to the picked icon.
    const photo = held.list.filter((o, at) => at !== held.at && o.icon.mode === "upload").slice(0, 1);
    const came = fresh.slice(photo.length);
    setHeld({ list: [picked, ...photo, ...came], at: 0 });
    setAsked({ times: asked.times + 1, came: came.length });
  }
  function use(chosen: Design) {
    setHeld({ list: [chosen, ...held.list.filter((o) => !sameIcon(o, chosen))].slice(0, ICON_CHOICES), at: 0 });
    onChange({ ...d, icon: chosen.icon });
    setByHand(false);
  }
  return (
    <div className="i-pick">
      <div className="i-choices" role="radiogroup" aria-label={t("icon.choices")} ref={group}>
        {held.list.map((o, i) => (
          <button
            type="button"
            role="radio"
            key={i}
            aria-checked={i === held.at}
            aria-label={iconLabel(t, o)}
            tabIndex={i === held.at ? 0 : -1}
            onClick={() => pick(i)}
            onKeyDown={(e) => move(e, i)}
          >
            <Art d={o} kind="icon" theme={theme} className="i-art" />
          </button>
        ))}
      </div>
      <div className="i-under">
        <button type="button" onClick={others}><RefreshCw size={18} aria-hidden="true" />{t("icon.others")}</button>
        <button type="button" aria-haspopup="dialog" onClick={() => setByHand(true)}>{t("icon.byHandOpen")}</button>
      </div>
      {/* The words end differently each time, or a second press would say nothing. */}
      <p role="status" className="i-said">{asked.times > 0 && `${t("icon.othersCame", { count: asked.came })}${asked.times % 2 ? "" : "\u00a0"}`}</p>
      {byHand && <IconParts design={held.list[held.at]} theme={theme} onUse={use} onCancel={() => setByHand(false)} />}
    </div>
  );
}
