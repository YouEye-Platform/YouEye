/**
 * Widget Settings Dialog
 *
 * Auto-generates a settings form from the widget's settings_schema, in the person's language. Every widget has the
 * Background section: None, Card or Colour, the chosen one being what the home draws now (widget-background.ts).
 * Used in edit mode when clicking the settings icon on a widget. Save writes only what was changed.
 */

"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useTranslations } from "next-intl";
import { X } from "lucide-react";
import { getWidgetMeta, type SettingsField } from "@/components/widgets";
import { useWidgetText } from "@/components/widgets/widget-text";
import { TitleStudio, initialDesign } from "@youeye/branding/studio";
import { getGreetingKey, greetingDesign } from "@/components/widgets/greeting-widget";
import { designSchema } from "@youeye/branding";
import { ClockThemePicker } from "@/components/widgets/clock-theme-picker";
import { BookmarksEditor } from "@/components/widgets/bookmarks-editor";
import type { BookmarkPage } from "@/components/widgets/bookmarks-widget";
import { cn } from "@/lib/utils";
import { widgetBackground, type WidgetBackground } from "./widget-background";

interface WidgetSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  widgetType: string;
  /** What the widget is called: its own name, for an app's too. */
  widgetName: string;
  /** The first name in the person's profile, which the greeting uses when none is typed. */
  profileName: string;
  currentSettings: Record<string, unknown>;
  /** Gets the changed settings only. */
  onSave: (settings: Record<string, unknown>) => void;
}

/** The colour offered when none was picked yet. */
const FIRST_COLOR = "#3b82f6";
const FIELD = "w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-ring";

function SettingsFieldInput({ field, label, description, placeholder, value, onChange }: {
  field: SettingsField;
  label: string;
  description?: string;
  placeholder?: string;
  value: unknown;
  onChange: (key: string, value: unknown) => void;
}) {
  const id = useId();
  const described = description ? `${id}-text` : undefined;
  if (field.type === "boolean") {
    return (
      <div className="flex items-center justify-between gap-3 py-1">
        <div>
          <label htmlFor={id} className="text-sm font-medium">{label}</label>
          {description && <div id={described} className="text-xs text-muted-foreground">{description}</div>}
        </div>
        <button
          id={id}
          type="button"
          role="switch"
          aria-checked={!!value}
          aria-describedby={described}
          onClick={() => onChange(field.key, !value)}
          className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", value ? "bg-primary" : "bg-input")}
        >
          <span className={cn("absolute left-0.5 top-0.5 size-4 rounded-full bg-white transition-transform", value ? "translate-x-4" : "translate-x-0")} />
        </button>
      </div>
    );
  }
  let input: ReactNode;
  if (field.type === "select") {
    input = (
      <select id={id} aria-describedby={described} value={(value as string) ?? field.default ?? ""} onChange={(e) => onChange(field.key, e.target.value)} className={FIELD}>
        {field.options?.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select>
    );
  } else if (field.type === "number") {
    input = (
      <input id={id} aria-describedby={described} type="number" value={(value as number) ?? field.default ?? 0} min={field.min} max={field.max} onChange={(e) => onChange(field.key, Number(e.target.value))} className={FIELD} />
    );
  } else {
    input = (
      <input id={id} aria-describedby={described} type="text" value={typeof value === "string" ? value : String(field.default ?? "")} placeholder={placeholder} onChange={(e) => onChange(field.key, e.target.value)} className={FIELD} />
    );
  }
  return (
    <div className="py-1">
      <label htmlFor={id} className="block text-sm font-medium">{label}</label>
      {description && <div id={described} className="text-xs text-muted-foreground">{description}</div>}
      <div className="mt-1.5">{input}</div>
    </div>
  );
}

/** What each choice saves: the words every version knows. */
const SAVED_STYLE = { none: "transparent", card: "default", color: "custom" } as const satisfies Record<WidgetBackground["kind"], string>;

function BackgroundSection({ background, onChange }: { background: WidgetBackground; onChange: (settings: Record<string, unknown>) => void }) {
  const t = useTranslations("widgetSettings");
  const name = useId();
  const color = (background.kind === "color" && background.color) || FIRST_COLOR;
  // A colour picked, then Card, then Colour again: the same colour.
  const [lastColor, setLastColor] = useState(color);
  const shownColor = background.kind === "color" ? color : lastColor;
  // An older version could save Colour without a colour, which draws none: a click on Colour or its picker gives it one.
  const noColor = background.kind === "color" && !background.color;
  const fillColor = noColor ? () => pickColor(FIRST_COLOR) : undefined;
  const pickColor = (picked: string) => { setLastColor(picked); onChange({ customBackgroundColor: picked }); };
  const swatches: Record<WidgetBackground["kind"], ReactNode> = {
    none: <span className="block h-8 w-full rounded-md border border-dashed border-muted-foreground/50" />,
    card: <span className="block h-8 w-full rounded-md border border-border bg-card" />,
    color: <span className="block h-8 w-full rounded-md border border-border" style={noColor ? undefined : { backgroundColor: shownColor }} />,
  };
  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-medium">{t("background")}</legend>
      <div className="grid grid-cols-3 gap-2">
        {(["none", "card", "color"] as const).map((kind) => (
          <label
            key={kind}
            className="relative flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-border p-2 hover:bg-accent has-checked:border-primary has-checked:bg-primary/5 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
          >
            <input
              type="radio"
              name={name}
              value={kind}
              checked={background.kind === kind}
              // The colour shown is the colour saved.
              onChange={() => onChange({ backgroundStyle: SAVED_STYLE[kind], ...(kind === "color" ? { customBackgroundColor: shownColor } : {}) })}
              onClick={kind === "color" ? fillColor : undefined}
              className="sr-only"
            />
            {swatches[kind]}
            <span className="text-xs font-medium">{t(kind)}</span>
          </label>
        ))}
      </div>
      {background.kind === "color" && (
        <div className="flex items-center gap-3">
          <input
            type="color"
            aria-label={t("pickColor")}
            value={/^#[0-9a-f]{6}$/i.test(shownColor) ? shownColor : FIRST_COLOR}
            onChange={(e) => pickColor(e.target.value)}
            onClick={fillColor}
            className="size-8 shrink-0 cursor-pointer rounded-md border border-border"
          />
          <input type="text" aria-label={t("pickColor")} value={background.color ?? ""} placeholder={FIRST_COLOR} onChange={(e) => pickColor(e.target.value)} className={`${FIELD} font-mono`} />
        </div>
      )}
    </fieldset>
  );
}

export function WidgetSettingsDialog({ open, onOpenChange, widgetType, widgetName, profileName, currentSettings, onSave }: WidgetSettingsDialogProps) {
  const tc = useTranslations("common");
  const tw = useTranslations("widgetSettings");
  const greeting = useTranslations("greeting");
  const translateInterface = useTranslations("interface");
  const text = useWidgetText();
  const meta = getWidgetMeta(widgetType);
  const contentRef = useRef<HTMLDivElement>(null);
  const [changes, setChanges] = useState<Record<string, unknown>>({});

  const [greetingKey, setGreetingKey] = useState(getGreetingKey);

  useEffect(() => { if (open) { setChanges({}); setGreetingKey(getGreetingKey()); } }, [open]);

  const defaults = Object.fromEntries((meta?.settingsSchema ?? []).flatMap((f) => f.default === undefined ? [] : [[f.key, f.default]]));
  const settings: Record<string, unknown> = { ...defaults, ...currentSettings, ...changes };
  const change = (key: string, value: unknown) => setChanges((prev) => ({ ...prev, [key]: value }));

  const handleSave = () => {
    if (Object.keys(changes).length) onSave(changes);
    onOpenChange(false);
  };

  const greetingName = (typeof settings.displayName === "string" && settings.displayName.trim()) || profileName || greeting("defaultName");
  const greetingWords = `${greeting(greetingKey)}, ${greetingName}`;
  // What is changed here is shown as it is changed; the saved title with the words the home shows.
  const changedTitle = designSchema.safeParse(changes.mytitle).data;
  const button = "rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[140] bg-black/50" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          // A choice open in Title Studio is closed first, by Title Studio; the settings stay.
          onEscapeKeyDown={(e) => { if (contentRef.current?.querySelector('.mytitle-scope [aria-expanded="true"]')) e.preventDefault(); }}
          ref={contentRef}
          className={cn(
            // In the middle without a transform: Title Studio's sheet on a phone is fixed to the screen, not to this box.
            "fixed inset-0 z-[141] m-auto h-fit max-h-[80vh] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border bg-popover text-popover-foreground shadow-xl outline-none",
            widgetType === "greeting" ? "w-[64rem]" : widgetType === "bookmarks" ? "w-96" : "w-80",
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
            <DialogPrimitive.Title className="min-w-0 truncate text-sm font-semibold">{tw("titleNamed", { name: widgetName })}</DialogPrimitive.Title>
            <DialogPrimitive.Close aria-label={tw("close")} className="shrink-0 rounded-md p-1 transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
              <X className="size-4" aria-hidden="true" />
            </DialogPrimitive.Close>
          </div>

          {!!meta?.settingsSchema?.length && (
            <div className="space-y-3 border-b px-4 py-3">
              {meta.settingsSchema.map((field) => (
                <SettingsFieldInput
                  key={field.key}
                  field={field}
                  label={text.settingLabel(widgetType, field.key)}
                  description={text.settingDescription(widgetType, field.key)}
                  placeholder={field.key === "displayName" ? profileName : undefined}
                  value={settings[field.key]}
                  onChange={change}
                />
              ))}
            </div>
          )}

          {widgetType === "greeting" && (
            <div className="border-b px-4 py-3">
              <p className="mb-3 text-sm text-muted-foreground">{translateInterface("m9dec5144aa15")}</p>
              <TitleStudio subject="greeting" design={changedTitle ?? greetingDesign(settings.mytitle, greetingWords) ?? initialDesign(greetingWords)} onChange={(design) => change("mytitle", design)} />
            </div>
          )}

          {widgetType === "clock" && (
            <div className="border-b px-4 py-3">
              <ClockThemePicker selectedThemeId={(settings.clockTheme as string) ?? "gradient"} onSelect={(themeId) => change("clockTheme", themeId)} />
            </div>
          )}

          {widgetType === "bookmarks" && (
            <div className="border-b px-4 py-3">
              <BookmarksEditor pages={(settings.pages as BookmarkPage[]) ?? []} onChange={(pages) => change("pages", pages)} />
            </div>
          )}

          <div className="px-4 py-3">
            <BackgroundSection background={widgetBackground(settings)} onChange={(next) => setChanges((prev) => ({ ...prev, ...next }))} />
          </div>

          <div className="sticky bottom-0 z-20 flex justify-end gap-2 border-t bg-popover px-4 py-3">
            <button type="button" onClick={() => onOpenChange(false)} className={cn(button, "hover:bg-accent")}>{tc("cancel")}</button>
            <button type="button" onClick={handleSave} className={cn(button, "bg-primary text-primary-foreground hover:bg-primary/90")}>{tc("save")}</button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
