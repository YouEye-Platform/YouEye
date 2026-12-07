"use client";

import { useRef, useState } from "react";
import { ArrowLeft, Moon, Sun, Undo2 } from "lucide-react";
import { defaultDesign, designSchema, fitDesign, type Design, type Theme } from "./lib/design";
import TitleBuilder from "./creative/TitleBuilder";
import IconStudio from "./creative/IconStudio";
import { firstIcon } from "./creative/icon-options";
import { createStarter } from "./creative/starter";
import type { Locks } from "./creative/data";
import type { TitleSubject } from "./creative/shared";
import { useBrandingTranslations } from "./locale";
import "./style.css";
import "./creative/rows.css";

/** The editable v1 document is the only durable state. Locks/history stay local. */
// Two steps in one place: the title, then the Icon studio. A caller that wants each step on its own page passes
// onNext (title → its icon page) and initialStage="icon" there.
export function TitleStudio({
  design, onChange, onContinue, onNext, onBack, onNameTyped, initialStage = "title", subject = "setup", initialTheme = "light",
}: {
  design: Design;
  onChange: (design: Design) => void;
  onContinue?: () => void;
  onNext?: () => void;
  onBack?: () => void;
  onNameTyped?: () => void;
  initialStage?: "title" | "icon";
  subject?: TitleSubject;
  initialTheme?: Theme;
}) {
  const t = useBrandingTranslations();
  const [stage, setStage] = useState(initialStage);
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [history, setHistory] = useState<Design[]>([]);
  const current = useRef(design);
  current.current = design;
  const [titleLocks, setTitleLocks] = useState<Locks>({ identity: false, colour: false, finish: false });

  function change(next: Design) {
    const parsed = fitDesign(designSchema.parse(next));
    if (JSON.stringify(parsed) === JSON.stringify(current.current)) return;
    const previous = current.current;
    setHistory((items) => [...items.slice(-19), previous]);
    current.current = parsed;
    onChange(parsed);
  }
  function undo() {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((items) => items.slice(0, -1));
    current.current = previous;
    onChange(previous);
  }
  const props = {
    d: design, theme, kind: stage, onChange: change,
    onMark: () => {}, onColours: () => {}, onDetails: () => {},
    onTheme: () => setTheme((value) => value === "light" ? "dark" : "light"),
    onNext: onNext ?? (() => setStage("icon")), titleLocks, onTitleLocks: setTitleLocks, subject,
  };
  return (
    <div className="mytitle-scope">
      <div className={`wild-studio${stage === "icon" ? " i-wide" : ""}`} data-artwork-theme={theme}>
        <div className="studio-actions">
          <button type="button" onClick={() => stage !== initialStage ? setStage(initialStage) : onBack?.()} disabled={stage === initialStage && !onBack}>
            <ArrowLeft size={16} />{t("studio.back")}
          </button>
          <button type="button" onClick={undo} disabled={!history.length}><Undo2 size={16} />{t("studio.undo")}</button>
          <button type="button" className="studio-theme" onClick={props.onTheme} aria-label={t("studio.switchBackground")}>
            {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}{t("studio.background")}
          </button>
        </div>
        {stage === "title" && <TitleBuilder {...props} kind="title" onNameTyped={onNameTyped} />}
        {stage === "icon" && <IconStudio {...props} kind="icon" onContinue={onContinue} />}
      </div>
    </div>
  );
}

export { renameDesign } from "./creative/icon-options";

/** A new title to start from: a random curated name with a font that can draw it, a palette and a style, and the
 * first icon made from it (its initials on a tile in its colours). Setup opens on this when nothing was saved. */
export function starterDesign(): Design {
  return firstIcon(createStarter());
}

export function initialDesign(name: string): Design {
  return fitDesign({ ...structuredClone(defaultDesign), name: name || "YouEye", icon: { ...defaultDesign.icon, mode: "monogram", letters: "" } });
}
