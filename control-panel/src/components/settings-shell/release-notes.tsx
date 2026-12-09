"use client";

import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ShownReleaseNotes } from "@/lib/releases/release-notes";
import { displayRelease } from "@/lib/version";

/**
 * Release notes in Settings, System (docs/release-notes.md): a folded "What's new" under an available update, one
 * quiet line after an update until the person opens it, a dot on the System item while that line waits, and the
 * history page. Notes are plain text: React escapes every string, nothing is read as markup.
 */

/** What /settings/api/appliance/release-notes answers. */
export type ReleaseNotesView = {
  language: string;
  installed: string | null;
  unavailable: boolean;
  update?: ShownReleaseNotes[];
  current: ShownReleaseNotes | null;
  history: ShownReleaseNotes[];
  unread: boolean;
};

/** Sent on the window once the person has seen the installed version's notes, so the System dot goes too. */
export const RELEASE_NOTES_SEEN_EVENT = "youeye:release-notes-seen";

const ROUTE = "/settings/api/appliance/release-notes";

/**
 * The release notes for this person, with the lines an update to candidate brings when one is given. They are read
 * again when candidate or refresh (the installed version and the update's phase) changes.
 */
export function useReleaseNotes(enabled: boolean, candidate?: string, refresh?: string) {
  const [view, setView] = useState<ReleaseNotesView | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const query = candidate ? `?candidate=${encodeURIComponent(candidate)}` : "";
    void fetch(ROUTE + query, { cache: "no-store", signal: controller.signal })
      .then(async response => { if (response.ok) setView(await response.json() as ReleaseNotesView); })
      // Release notes never get in the way: without them the screens show nothing about them.
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, candidate, refresh]);
  return enabled ? view : null;
}

/** Remember that the person has seen the installed version's notes. */
export async function markReleaseNotesSeen(): Promise<boolean> {
  try {
    const csrf = await fetch("/settings/api/auth/csrf", { cache: "no-store" }).then(response => response.json()).catch(() => ({}));
    if (typeof csrf.csrfToken !== "string") return false;
    const response = await fetch(`${ROUTE}/seen`, { method: "POST", headers: { "X-CSRF-Token": csrf.csrfToken } });
    if (!response.ok) return false;
    const body = await response.json().catch(() => ({}));
    window.dispatchEvent(new CustomEvent(RELEASE_NOTES_SEEN_EVENT, { detail: typeof body.seen === "string" ? body.seen : null }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this admin has unread release notes (the System dot), until they open them. Read again on every move
 * within Settings (refresh), so an update finished while Settings stays open shows its dot; a "seen" clears the dot
 * of the version it names only.
 */
export function useReleaseNotesUnread(isAdmin: boolean, refresh?: string) {
  const view = useReleaseNotes(isAdmin, undefined, refresh);
  const [seen, setSeen] = useState<string | null>(null);
  useEffect(() => {
    const onSeen = (event: Event) => setSeen((event as CustomEvent<string | null>).detail ?? null);
    window.addEventListener(RELEASE_NOTES_SEEN_EVENT, onSeen);
    return () => window.removeEventListener(RELEASE_NOTES_SEEN_EVENT, onSeen);
  }, []);
  return !!view?.unread && !!view.installed && seen !== view.installed;
}

/** The small dot beside System, with a name for screen readers. */
export function ReleaseNotesDot() {
  const t = useTranslations("releaseNotes");
  return <>
    <span className="ml-auto size-2 shrink-0 rounded-full bg-primary" aria-hidden="true" />
    <span className="sr-only">{t("unreadDot")}</span>
  </>;
}

function languageName(code: string, locale: string) {
  try { return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code; }
  catch { return code; }
}

/** The lines, newest first: "YouEye <line>", the summary, New / Improved / Fixed, the internal count. */
export function ReleaseNotesLines({ lines, heading = "h3" }: { lines: ShownReleaseNotes[]; heading?: "h2" | "h3" }) {
  const t = useTranslations("releaseNotes");
  const locale = useLocale();
  const Heading = heading;
  return <div className="space-y-5">
    {lines.map(line => <section key={line.line} className="space-y-2" lang={line.language}>
      <Heading className={heading === "h2" ? "text-base font-semibold" : "text-sm font-semibold"} lang={locale}>{t("lineTitle", { line: displayRelease(line.line) })}</Heading>
      {line.fallback && <p className="text-[13px] text-muted-foreground" lang={locale}>{t("shownIn", { language: languageName(line.language, locale) })}</p>}
      {line.summary && <p className="text-sm leading-relaxed">{line.summary}</p>}
      {(["new", "improved", "fixed"] as const).map(kind => line[kind].length > 0 && <div key={kind}>
        <p className="text-[13px] font-medium text-muted-foreground" lang={locale}>{t(kind)}</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-relaxed">
          {line[kind].map((entry, index) => <li key={index}>{entry}</li>)}
        </ul>
      </div>)}
      {line.internalCount > 0 && <p className="text-[13px] text-muted-foreground" lang={locale}>{t("internal", { count: line.internalCount })}</p>}
    </section>)}
  </div>;
}

/** A disclosure, closed until the person opens it. */
function Folded({ label, children, onOpen, unread }: { label: string; children: React.ReactNode; onOpen?: () => void; unread?: boolean }) {
  return <details className="group" onToggle={event => { if (event.currentTarget.open) onOpen?.(); }}>
    <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
      <span className="min-w-0">{label}</span>
      {unread && <span className="size-2 shrink-0 rounded-full bg-primary group-open:hidden" aria-hidden="true" />}
    </summary>
    <div className="mt-2 pl-6">{children}</div>
  </details>;
}

/** Under an available update: what it brings, folded. Nothing at all without notes. */
export function WhatsNew({ lines }: { lines: ShownReleaseNotes[] | undefined }) {
  const t = useTranslations("releaseNotes");
  if (!lines?.length) return null;
  return <Folded label={t("whatsNew")}><ReleaseNotesLines lines={lines} /></Folded>;
}

/** After an update, until opened: one quiet line that opens the installed line's notes and marks them seen. */
export function WhatsNewSinceUpdate({ view }: { view: ReleaseNotesView | null }) {
  const t = useTranslations("releaseNotes");
  const [opened, setOpened] = useState(false);
  const open = useCallback(() => { if (!opened) { setOpened(true); void markReleaseNotesSeen(); } }, [opened]);
  if (!view?.unread || !view.current || !view.installed) return null;
  return <Folded label={t("whatsNewIn", { version: displayRelease(view.installed) })} onOpen={open} unread={!opened}>
    <ReleaseNotesLines lines={[view.current]} />
  </Folded>;
}

/** The history page: every line up to the installed one, newest first. */
export function ReleaseNotesHistoryPage() {
  const [view, setView] = useState<ReleaseNotesView | null | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(ROUTE, { cache: "no-store", signal: controller.signal })
      .then(async response => { if (!response.ok) throw new Error(String(response.status)); setView(await response.json() as ReleaseNotesView); })
      .catch(() => { if (!controller.signal.aborted) setView(null); });
    return () => controller.abort();
  }, []);
  return <ReleaseNotesHistory view={view} />;
}

/** The history page's content: loading (undefined), unreadable (null) or the answer. */
export function ReleaseNotesHistory({ view }: { view: ReleaseNotesView | null | undefined }) {
  const t = useTranslations("releaseNotes");
  // Reading the history counts as seeing the installed version's notes.
  const unread = !!view?.unread && !!view.current;
  useEffect(() => { if (unread) void markReleaseNotesSeen(); }, [unread]);
  if (view === undefined) return <p className="text-sm text-muted-foreground" role="status">{t("loading")}</p>;
  if (!view?.history.length) return <p className="text-sm text-muted-foreground" role="status">{view?.unavailable || !view ? t("unavailable") : t("empty")}</p>;
  return <ReleaseNotesLines lines={view.history} heading="h2" />;
}
