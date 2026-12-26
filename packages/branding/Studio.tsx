"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowLeft, Undo2 } from "lucide-react";
import { defaultDesign, designSchema, fitDesign, type Design, type Theme } from "./lib/design";
import TitleBuilder from "./creative/TitleBuilder";
import { IconPick } from "./creative/IconPick";
import { firstIcon, renameDesign } from "./creative/icon-options";
import { createStarter } from "./creative/starter";
import type { Locks } from "./creative/data";
import type { TitleSubject } from "./creative/shared";
import { useBrandingTranslations } from "./locale";
import "./style.css";
import "./creative/rows.css";

type Stage = "title" | "icon";

/** The editable v1 document is the only durable state. Locks/history stay local. */
// Two steps in one place: the title, then its icon. Setup gives the icon step its own page's heading and buttons
// (iconPage) and is told which step is shown (onStage).
export function TitleStudio({
  design, onChange, iconPage, onStage, onBack, onNameTyped, initialStage = "title", subject = "setup", initialTheme = "light",
}: {
  design: Design;
  onChange: (design: Design) => void;
  iconPage?: (parts: { title: string; lead?: string; picker: ReactNode; back: () => void }) => ReactNode;
  onStage?: (stage: Stage) => void;
  onBack?: () => void;
  onNameTyped?: () => void;
  initialStage?: Stage;
  subject?: TitleSubject;
  initialTheme?: Theme;
}) {
  const t = useBrandingTranslations();
  const pageTheme = usePageTheme();
  const [stage, setStage] = useState(initialStage);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [history, setHistory] = useState<Design[]>([]);
  const current = useRef(design);
  current.current = design;
  const [titleLocks, setTitleLocks] = useState<Locks>({ identity: false, colour: false, finish: false });

  function accept(next: Design) {
    const parsed = fitDesign(designSchema.parse(next));
    if (JSON.stringify(parsed) === JSON.stringify(current.current)) return false;
    current.current = parsed;
    onChange(parsed);
    return true;
  }
  function change(next: Design) {
    const previous = current.current;
    if (accept(next)) setHistory((items) => [...items.slice(-19), previous]);
  }
  // Undo is the title page's own: a title it brings back keeps the icon picked since.
  function changeIcon(next: Design) {
    if (accept(next)) setHistory((items) => items.map((item) => ({ ...item, icon: renameDesign(current.current, item.name).icon })));
  }
  function undo() {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((items) => items.slice(0, -1));
    current.current = previous;
    onChange(previous);
  }
  const root = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  function show(next: Stage) {
    moved.current = true;
    setStage(next);
    onStage?.(next);
  }
  // The other step replaces what was pressed: its heading takes the focus and is said. Setup's page does its own.
  const ownPage = !!iconPage;
  useEffect(() => {
    if (!moved.current || ownPage) return;
    const heading = root.current?.querySelector("h2");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus();
  }, [stage, ownPage]);

  if (stage === "icon") {
    const back = () => show("title");
    const title = subject === "greeting" ? t("icon.pick") : t("icon.pickFor", { name: design.name });
    const lead = subject === "setup" ? t("icon.leadSetup") : subject === "server" ? t("icon.lead") : undefined;
    const pick = <IconPick d={design} theme={pageTheme} onChange={changeIcon} />;
    if (iconPage) return iconPage({ title, lead, back, picker: <div className="mytitle-scope i-page"><div className="wild-studio">{pick}</div></div> });
    return (
      <div className="mytitle-scope i-page" ref={root}>
        <div className="wild-studio">
          <div className="studio-actions"><button type="button" onClick={back}><ArrowLeft size={16} />{t("studio.back")}</button></div>
          <header><h2>{title}</h2>{lead && <p>{lead}</p>}</header>
          {pick}
        </div>
      </div>
    );
  }
  return (
    <div className="mytitle-scope" ref={root}>
      <div className="wild-studio" data-artwork-theme={theme}>
        <div className="studio-actions">
          <button type="button" onClick={onBack} disabled={!onBack}><ArrowLeft size={16} />{t("studio.back")}</button>
          <button type="button" onClick={undo} disabled={!history.length}><Undo2 size={16} />{t("studio.undo")}</button>
        </div>
        <TitleBuilder
          d={design} theme={theme} kind="title" onChange={change} onNameTyped={onNameTyped} subject={subject}
          onTheme={() => setTheme((value) => value === "light" ? "dark" : "light")}
          onNext={() => show("icon")} titleLocks={titleLocks} onTitleLocks={setTitleLocks}
        />
      </div>
    </div>
  );
}

const watchTheme = (changed: () => void) => {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
};
/** The page's own light or dark: the icons are seen as they will be on it. */
const usePageTheme = () => useSyncExternalStore<Theme>(
  watchTheme, () => document.documentElement.classList.contains("dark") ? "dark" : "light", () => "light",
);

export { renameDesign } from "./creative/icon-options";

/** A new title to start from: the given name or a random curated one, with a font that can draw it, a palette and a
 * style, and the first icon made from it (its initials on a tile in its colours). Setup opens on this when nothing was
 * saved. */
export function starterDesign(name?: string): Design {
  return firstIcon(createStarter(Math.random, name));
}

export function initialDesign(name: string): Design {
  return fitDesign({ ...structuredClone(defaultDesign), name: name || "YouEye", icon: { ...defaultDesign.icon, mode: "monogram", letters: "" } });
}
