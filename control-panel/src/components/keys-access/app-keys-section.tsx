"use client";

import { useFormatter, useNow, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { uiSettingsApi } from "@/components/settings-shell/api-base";
import { makeAction } from "./app-key-actions";

/** One app that takes the person's own key (`AppKeyRow` in lib/vault/rows.ts). */
interface AppKeyRow {
  appId: string;
  name: string;
  makes: boolean;
  /** Removing or replacing a key YouEye made takes it out of the app (its api-user file has `remove:` steps). */
  removes: boolean;
  hint?: string;
  state: "made" | "added" | "needs_key" | "not_yet";
  refused?: boolean;
  createdAt?: string;
  used: { by: string; at: string }[];
}

const API = "/settings/api/vault/keys";
/** The vault's rule for a pasted key: one line, up to 4096 characters. */
const MAX_KEY_LENGTH = 4096;

async function csrfToken(): Promise<string> {
  const body = await fetch("/settings/api/auth/csrf").then((response) => response.json());
  return body.csrfToken as string;
}

/** The person's rows, or null when they could not be loaded. */
async function fetchRows(): Promise<AppKeyRow[] | null> {
  try {
    const response = await fetch(API, { cache: "no-store" });
    if (!response.ok) return null;
    return ((await response.json()) as { apps: AppKeyRow[] }).apps;
  } catch {
    return null;
  }
}

/** The pictures of the person's apps as their app list shows them (a Lucide name or none gives the letter). */
async function fetchPictures(): Promise<Map<string, string>> {
  try {
    const response = await fetch(uiSettingsApi("apps/drawer"));
    if (!response.ok) return new Map();
    const { apps } = await response.json() as { apps?: { id: string; icon?: string | null; custom_icon_url?: string | null }[] };
    return new Map((apps ?? []).flatMap((app) => {
      const icon = app.custom_icon_url || app.icon || "";
      return /^(data:image\/|https?:\/\/|\/)/.test(icon) ? [[app.id, icon] as [string, string]] : [];
    }));
  } catch {
    return new Map();
  }
}

/** The app's mark: its picture, or its first letter. */
function AppMark({ name, picture }: { name: string; picture?: string }) {
  const [broken, setBroken] = useState(false);
  return (
    <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-muted text-[15px] font-semibold text-foreground">
      {picture && !broken
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={picture} alt="" className="size-9 object-cover" onError={() => setBroken(true)} />
        : name.charAt(0).toUpperCase()}
    </span>
  );
}

type Change = "make" | "add" | "remove";
type Confirming = { appId: string; change: "make" | "remove" } | null;

/**
 * App keys: the person's own key in each app, so Drive, other apps and their agents reach their things there. A row
 * says how the key came (made by YouEye, added by the person, or needed), who used it and when, and offers what the
 * person can do. On a phone a row shows its name, state and any action that needs the person; the rest opens under it.
 */
export function AppKeysSection() {
  const t = useTranslations("appKeys");
  const format = useFormatter();
  const now = useNow({ updateInterval: 60_000 });
  const [rows, setRows] = useState<AppKeyRow[] | null>(null);
  const [pictures, setPictures] = useState<Map<string, string>>(new Map());
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<{ appId: string; change: Change } | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [message, setMessage] = useState<{ appId: string; text: string; error: boolean; detail?: string } | null>(null);
  /** The app whose "Make key" just failed: the person may add their own key instead. */
  const [cannotMake, setCannotMake] = useState<string | null>(null);
  const keyInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const apps = await fetchRows();
    if (apps) setRows(apps);
    setLoadFailed(!apps);
  }, []);

  useEffect(() => {
    let live = true;
    void fetchRows().then((apps) => {
      if (!live) return;
      if (apps) setRows(apps);
      else setLoadFailed(true);
    });
    void fetchPictures().then((found) => { if (live) setPictures(found); });
    return () => { live = false; };
  }, []);
  useEffect(() => { if (adding) keyInput.current?.focus(); }, [adding]);

  function errorText(code: unknown, app: string): string {
    switch (code) {
      case "refused": return t("refusedError", { app });
      case "add_key": return t("cannotMakeError", { app });
      case "busy": return t("busyError", { app });
      case "not_installed":
      case "no_person_keys": return t("goneError", { app });
      case "no_person": return t("noPersonError");
      default: return t("failedError");
    }
  }

  async function change(row: AppKeyRow, kind: Change, body?: { key: string }) {
    setBusy({ appId: row.appId, change: kind });
    setMessage(null);
    try {
      const response = await fetch(`${API}/${encodeURIComponent(row.appId)}`, {
        method: kind === "make" ? "POST" : kind === "add" ? "PUT" : "DELETE",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfToken() },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const answer = await response.json().catch(() => ({})) as { error?: unknown; message?: unknown; unchecked?: string };
      if (!response.ok) {
        const detail = answer.error === "add_key" && typeof answer.message === "string" ? answer.message : undefined;
        setMessage({ appId: row.appId, text: errorText(answer.error, row.name), error: true, ...(detail ? { detail } : {}) });
        if (kind === "make" && answer.error === "add_key") {
          // YouEye could not make one (the person never opened the app, or it refused): offer their own at once.
          setCannotMake(row.appId);
          if (adding !== row.appId) setDraft("");
          setAdding(row.appId);
          setOpen(row.appId);
        }
        // A failed make changes the row (the old key is marked refused): show it as it is now.
        if (kind === "make") await load();
        return;
      }
      if (cannotMake === row.appId) setCannotMake(null);
      if (kind === "add") {
        setAdding(null);
        setDraft("");
      }
      setMessage({
        appId: row.appId, error: false,
        text: kind === "make" ? t("madeNotice", { app: row.name })
          : kind === "add" ? (answer.unchecked ? t("uncheckedNotice", { app: row.name }) : t("addedNotice", { app: row.name }))
          : t("removedNotice", { app: row.name }),
      });
      await load();
    } catch {
      setMessage({ appId: row.appId, text: t("failedError"), error: true });
    } finally {
      setBusy(null);
    }
  }

  function submitKey(event: FormEvent, row: AppKeyRow) {
    event.preventDefault();
    const key = draft.trim();
    if (!key) return;
    if (key.length > MAX_KEY_LENGTH || /[\r\n]/.test(key)) {
      setMessage({ appId: row.appId, text: t("oneLineError"), error: true });
      return;
    }
    void change(row, "add", { key });
  }

  function startAdding(row: AppKeyRow) {
    setAdding(row.appId);
    setDraft("");
    setOpen(row.appId);
    setMessage(null);
  }

  function day(iso: string): string {
    const date = new Date(iso);
    return format.dateTime(date, date.getFullYear() === now.getFullYear()
      ? { day: "numeric", month: "long" } : { day: "numeric", month: "long", year: "numeric" });
  }

  function stateLine(row: AppKeyRow): string {
    if (row.refused) return row.makes ? t("refusedMade", { app: row.name }) : t("refusedAdded", { app: row.name });
    if (row.state === "made" && row.createdAt) return t("made", { date: day(row.createdAt) });
    if (row.state === "added" && row.createdAt) return t("added", { date: day(row.createdAt) });
    if (row.state === "not_yet") return t("notYet");
    return t("cannotMake", { app: row.name });
  }

  /** The short state a phone row shows while closed. */
  function shortState(row: AppKeyRow): string {
    if (row.state === "made") return t("madeShort");
    if (row.state === "added") return t("addedShort");
    if (row.state === "not_yet") return t("notYetShort");
    return t("needsKeyShort");
  }

  const confirmRow = confirming && rows?.find((row) => row.appId === confirming.appId);

  return (
    <section className="settings-section" aria-labelledby="app-keys-title">
      <h2 id="app-keys-title" className="settings-section-title">{t("title")}</h2>
      <p className="settings-section-hint">{t("hint")}</p>

      {!rows && !loadFailed && (
        <p className="settings-note flex items-center gap-2" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />{t("loading")}
        </p>
      )}
      {loadFailed && (
        <div className="settings-note flex flex-wrap items-center gap-3" role="alert">
          <span>{t("loadFailed")}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => { setLoadFailed(false); void load(); }}>{t("retry")}</Button>
        </div>
      )}
      {rows && rows.length === 0 && <p className="settings-note">{t("empty")}</p>}

      {rows && rows.length > 0 && (
        <ul className="settings-group" aria-labelledby="app-keys-title">
          {rows.map((row) => {
            const needsYou = row.state === "needs_key";
            const isOpen = open === row.appId;
            const working = busy?.appId === row.appId ? busy.change : null;
            const lastUse = row.used[0];
            const rowMessage = message?.appId === row.appId ? message : null;
            const detailsId = `app-key-${row.appId}`;
            const make = makeAction(row);
            return (
              <li key={row.appId}>
                <div className="settings-item items-start sm:items-center">
                  <AppMark name={row.name} picture={pictures.get(row.appId)} />
                  <span className="settings-item-text">
                    <span className="settings-item-label">{row.name}</span>
                    {!isOpen && <span className="settings-item-hint sm:hidden">{shortState(row)}</span>}
                    <span className={`settings-item-hint ${isOpen ? "" : "max-sm:hidden"}`}>
                      {stateLine(row)}
                      {row.used.length > 0 && <> {t("usedBy", { names: format.list(row.used.map((use) => use.by), { type: "conjunction" }) })}</>}
                    </span>
                    {isOpen && lastUse && (
                      <span className="settings-item-hint sm:hidden">{t("lastUsed", { when: format.relativeTime(new Date(lastUse.at), now) })}</span>
                    )}
                  </span>
                  {needsYou && (
                    <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground max-sm:hidden">
                      <span className="size-2 rounded-full bg-amber-500" aria-hidden="true" />{t("needsKey")}
                    </span>
                  )}
                  {lastUse && !needsYou && (
                    <span className="settings-item-value max-sm:hidden">
                      {t("lastUsed", { when: format.relativeTime(new Date(lastUse.at), now) })}
                    </span>
                  )}
                  <button type="button" className="-mr-2 grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
                    aria-expanded={isOpen} aria-controls={`${detailsId}-actions`} aria-label={isOpen ? t("hideDetails", { app: row.name }) : t("showDetails", { app: row.name })}
                    onClick={() => { setOpen(isOpen ? null : row.appId); if (isOpen && adding === row.appId) setAdding(null); }}>
                    <ChevronDown className={`size-4 ${isOpen ? "rotate-180" : ""}`} aria-hidden="true" />
                  </button>
                  <div id={`${detailsId}-actions`} className={`settings-item-actions max-sm:w-full max-sm:pl-[calc(2.25rem+.875rem)] ${isOpen || needsYou ? "" : "max-sm:hidden"}`}>
                    {/* A key YouEye made is made again only once confirmed (`makeAction`). */}
                    {make && (
                      <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)}
                        onClick={() => make.confirm ? setConfirming({ appId: row.appId, change: "make" }) : void change(row, "make")}>
                        {working === "make" && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t(make.label)}
                      </Button>
                    )}
                    {adding !== row.appId && (!row.makes || needsYou || cannotMake === row.appId) && (
                      <Button type="button" size="sm" variant={needsYou ? "default" : "outline"} disabled={Boolean(busy)}
                        onClick={() => startAdding(row)}>
                        {row.state === "added" ? t("replace") : t("add")}
                      </Button>
                    )}
                    {(row.state === "made" || row.state === "added" || row.refused) && (
                      <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" disabled={Boolean(busy)}
                        onClick={() => setConfirming({ appId: row.appId, change: "remove" })}>
                        {working === "remove" && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("remove")}
                      </Button>
                    )}
                  </div>
                </div>

                {/* What happened first, then the form it may lead to (a failed Make key opens Add key). */}
                <p role={rowMessage?.error ? "alert" : "status"}
                  className={`px-4 pb-3 text-[13px] empty:hidden ${rowMessage?.error ? "text-destructive" : "text-muted-foreground"}`}>
                  {rowMessage?.text}
                  {rowMessage?.detail && <span className="mt-0.5 block text-muted-foreground">{rowMessage.detail}</span>}
                </p>
                {adding === row.appId && (
                  <form id={detailsId} className="settings-panel space-y-2" onSubmit={(event) => submitKey(event, row)}>
                    <label htmlFor={`${detailsId}-key`} className="block text-sm font-medium">{t("keyLabel", { app: row.name })}</label>
                    <p className="text-[13px] text-muted-foreground">{row.hint || t("keyHint", { app: row.name })}</p>
                    <div className="flex flex-wrap gap-2">
                      <Input ref={keyInput} id={`${detailsId}-key`} className="min-w-0 flex-1 basis-60 font-mono" type="password"
                        autoComplete="off" spellCheck={false} value={draft} maxLength={MAX_KEY_LENGTH + 64}
                        onChange={(event) => setDraft(event.target.value)} />
                      <Button type="submit" size="sm" disabled={Boolean(busy) || !draft.trim()}>
                        {working === "add" && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("save")}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" disabled={working === "add"}
                        onClick={() => { setAdding(null); setDraft(""); setMessage(null); }}>{t("cancel")}</Button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {confirmRow && confirming && (
        <ConfirmDialog
          open
          title={confirming.change === "make" ? t("makeNewTitle", { app: confirmRow.name }) : t("removeTitle", { app: confirmRow.name })}
          description={confirming.change === "make" ? t(makeAction(confirmRow)?.confirm ?? "makeNewBody", { app: confirmRow.name })
            : confirmRow.refused ? t("removeRefusedBody", { app: confirmRow.name })
            : confirmRow.state === "made" ? t(confirmRow.removes ? "removeMadeBody" : "removeKeptBody", { app: confirmRow.name })
            // A pasted key: it keeps working in the app.
            : t("removeAddedBody", { app: confirmRow.name })}
          confirmLabel={confirming.change === "make" ? t("makeNew") : t("remove")}
          cancelLabel={t("cancel")}
          destructive={confirming.change === "remove"}
          onConfirm={() => { const row = confirmRow; const kind = confirming.change; setConfirming(null); void change(row, kind); }}
          onCancel={() => setConfirming(null)}
        />
      )}
    </section>
  );
}
