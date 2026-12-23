"use client";

/**
 * The person's key for a connection whose connect file needed it (`keyNeeded` on `GET /api/bridges`): "Connect
 * ImmichFrame to Immich", why YouEye has no working key, a field for the person's own key with where to find it, and
 * Connect (`PUT /api/bridges/<id>/key`: the key is checked with the app, kept in their vault, and the file runs
 * again) or Skip for now. Shown in the Market after an install or a Connect, and in Settings → Apps → Connections.
 */

import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** What `GET /api/bridges` says of a connection that needs its person's key (`withKeyNeeds`). */
export interface ConnectionKeyNeed {
  app: string;
  name: string;
  hint?: string;
  mine: boolean;
  /** The connection has no person yet, or its person has no keys any more: whoever adds their key makes it theirs. */
  anyone?: boolean;
}

export interface KeyNeedingConnection {
  id: string;
  from: string;
  to: string;
  keyNeeded?: ConnectionKeyNeed;
  lastWiring?: { state: string; reason?: string };
}

/** The longest key Keys and access keeps (one line). */
const MAX_KEY_LENGTH = 4096;

type Answer = { error?: unknown; message?: unknown; unchecked?: unknown; wiring?: { state?: unknown; reason?: unknown } };

export function ConnectionKeyForm({ connection, fromName, send, onDone, onSkip, autoFocus = false }: {
  connection: KeyNeedingConnection & { keyNeeded: ConnectionKeyNeed };
  /** The consumer's display name. */
  fromName: string;
  /** The request: `PUT /api/bridges/<id>/key` with the host page's CSRF token. */
  send: (bridgeId: string, key: string) => Promise<Response>;
  /** After a key was kept (the connection is read again). */
  onDone: () => void | Promise<void>;
  onSkip?: () => void;
  autoFocus?: boolean;
}) {
  const t = useTranslations("connectionKey");
  const need = connection.keyNeeded;
  const app = need.name;
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; detail?: string; error: boolean } | null>(null);
  // Connected with the key: only the answer stays.
  const [connected, setConnected] = useState<string | null>(null);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);

  function errorText(code: unknown): string {
    switch (code) {
      case "refused": return t("refusedError", { app });
      case "busy": return t("busyError", { app });
      case "not_yours": return t("notYoursError", { app });
      case "no_person": return t("noPersonError");
      case "not_found": return t("goneError");
      case "not_active": return t("notActiveError", { app });
      case "not_needed": return t("notNeededError");
      default: return t("failedError");
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const key = draft.trim();
    if (!key || busy) return;
    if (key.length > MAX_KEY_LENGTH || /[\r\n]/.test(key)) {
      setMessage({ text: t("oneLineError"), error: true });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const response = await send(connection.id, key);
      const answer = await response.json().catch(() => ({})) as Answer;
      if (!response.ok) {
        setMessage({ text: errorText(answer.error), error: true,
          ...(answer.error === "refused" && typeof answer.message === "string" ? { detail: answer.message } : {}) });
        return;
      }
      setDraft("");
      if (answer.wiring?.state === "failed") {
        // Kept, but the file failed again (a key without the rights it needs, the app down): why, and the form stays.
        setMessage({ error: true, text: t("keptNotConnected", { from: fromName, app }),
          ...(typeof answer.wiring.reason === "string" ? { detail: answer.wiring.reason } : {}) });
      } else {
        setConnected(typeof answer.unchecked === "string" ? t("uncheckedConnected", { from: fromName, app }) : t("connected", { from: fromName, app }));
      }
      await onDone();
    } catch {
      setMessage({ text: t("failedError"), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (connected) return <p role="status" className="text-[13px] text-muted-foreground">{connected}</p>;
  const reason = connection.lastWiring?.state === "failed" ? connection.lastWiring.reason : undefined;
  return (
    <form className="space-y-2.5" onSubmit={(event) => void submit(event)} aria-labelledby={`${ids}-title`}>
      <p id={`${ids}-title`} className="text-sm font-medium [overflow-wrap:anywhere]">{t("title", { from: fromName, app })}</p>
      <p className="text-[13px] text-muted-foreground">{t("why", { from: fromName, app })}</p>
      {reason && <p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{reason}</p>}
      <div className="space-y-1.5">
        <label htmlFor={`${ids}-key`} className="block text-sm font-medium">{t("keyLabel", { app })}</label>
        <div className="flex flex-wrap gap-2">
          <Input ref={input} id={`${ids}-key`} className="min-w-0 flex-1 basis-60 font-mono" type="password"
            autoComplete="off" spellCheck={false} value={draft} maxLength={MAX_KEY_LENGTH + 64}
            aria-describedby={`${ids}-where`} onChange={(event) => setDraft(event.target.value)} />
        </div>
      </div>
      <div id={`${ids}-where`} className="text-[13px] text-muted-foreground">
        <p className="font-medium text-foreground">{t("whereTitle")}</p>
        <p className="mt-0.5 whitespace-pre-line [overflow-wrap:anywhere]">{need.hint || t("whereDefault", { app })}</p>
      </div>
      <p role={message?.error ? "alert" : "status"} className={`text-[13px] empty:hidden ${message?.error ? "text-destructive" : "text-muted-foreground"}`}>
        {message?.text}
        {message?.detail && <span className="mt-0.5 block text-muted-foreground [overflow-wrap:anywhere]">{message.detail}</span>}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        {onSkip && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onSkip}>{t("skip")}</Button>}
        <Button type="submit" size="sm" disabled={busy || !draft.trim()} aria-busy={busy}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("connect")}
        </Button>
      </div>
    </form>
  );
}

/**
 * The connections of `appId` that wait for the signed-in person's key, each with its form: shown in the Market's app
 * page once the app is installed (after its install's connections, a Connect or a Try again: `refresh` changes). A
 * skipped one stays in Settings → Apps → Connections and Keys and access.
 */
export function ConnectionKeyRequests({ appId, nameOf, send, refresh = 0, onDone, className }: {
  appId: string;
  nameOf: (appId: string) => string;
  send: (bridgeId: string, key: string) => Promise<Response>;
  refresh?: number;
  onDone?: () => void | Promise<void>;
  className?: string;
}) {
  const t = useTranslations("connectionKey");
  const [waiting, setWaiting] = useState<Array<KeyNeedingConnection & { keyNeeded: ConnectionKeyNeed }>>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [shown, setShown] = useState(false);

  const read = async () => {
    const response = await fetch(`/api/bridges?appId=${encodeURIComponent(appId)}`, { cache: "no-store" }).catch(() => null);
    if (!response?.ok) return null;
    const body = await response.json().catch(() => null);
    const bridges: KeyNeedingConnection[] = Array.isArray(body) ? body : Array.isArray(body?.bridges) ? body.bridges : [];
    return bridges.filter((bridge): bridge is KeyNeedingConnection & { keyNeeded: ConnectionKeyNeed } =>
      (bridge.from === appId || bridge.to === appId) && !!bridge.keyNeeded?.mine);
  };

  useEffect(() => {
    let live = true;
    void read().then((found) => {
      if (!live || !found) return;
      setWaiting(found);
      setShown(found.length > 0);
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read again when the page says something changed
  }, [appId, refresh]);

  const open = waiting.filter((connection) => !skipped.includes(connection.id));
  if (!shown) return null;
  return (
    <section aria-label={t("sectionLabel")} className={`rounded-2xl border bg-card p-5 ${className ?? ""}`}>
      {open.length === 0 ? (
        <p role="status" className="text-[13px] text-muted-foreground">{t("skipped")}</p>
      ) : (
        <ul className="space-y-5">
          {open.map((connection, index) => (
            <li key={connection.id} className={index > 0 ? "border-t pt-5" : ""}>
              <ConnectionKeyForm connection={connection} fromName={nameOf(connection.from)} send={send}
                onSkip={() => setSkipped((ids) => [...ids, connection.id])}
                onDone={async () => { await onDone?.(); }} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
