"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { EyeOff, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import { csrfToken } from "@/components/keys-access/agent-access-shared";
import { PageHeader } from "./page-header";
import { DriveVersionsSection, type DriveVersionsOverview } from "./drive-versions-section";

type FolderMembers = "everyone" | "admins" | string[];
type FolderLevel = "view" | "edit";
type Names = Partial<Record<string, string>>;
interface LibraryFolder { id: string; names: Names; members: FolderMembers; level: FolderLevel; apps: string[] }
interface SharedSpace {
  group: string; members: "everyone" | string[]; sizeBytes: number | null; apps: string[]; available?: boolean;
  /** A space of the Library: its names, and its folders. */
  names?: Names; folders?: LibraryFolder[];
}

/** GET /settings/api/drive (lib/drive/service.ts driveOverview): sizes and names, never anyone's files. */
interface DriveOverview {
  time_machine: {
    enabled: boolean; limit_bytes: number; rooms: Array<{ people: number; used: number; free: number }>;
    disks: Array<{ person: string; name: string; used: number | null; mounted: boolean; available?: boolean }>;
  };
  defaultHomeLimitBytes: number | null;
  homes: Array<{
    person: string; username: string; name: string; state: "active" | "disabled" | "removed" | "gone";
    limitBytes: number | null; usedBytes: number | null; deleteWithPerson: boolean;
    /** false: on storage that isn't connected. */
    available?: boolean;
  }>;
  shared: SharedSpace[];
  people: Array<{ id: string; username: string; name: string }>;
  /** Absent from a Control Panel before older versions. */
  versions?: DriveVersionsOverview;
  /** The installed apps that open files (absent from an older Control Panel's answer). */
  openWith?: Array<{ app: string; name: string; on: boolean; office: boolean; types: string[] }>;
}

const GB = 1000 ** 3;
/** The limits offered, in GB; "none" is no limit. */
const LIMITS = [5, 10, 25, 50, 100, 250, 500, 1000, 2000];

/** A change the Control Panel refused: its status and, when the answer said why, the reason. */
export class DriveChangeFailed extends Error {
  constructor(readonly status: number, readonly reason: string | null) {
    super(reason ?? String(status));
  }
}

export async function driveChange(path: string, method: "PATCH" | "DELETE", body?: unknown): Promise<void> {
  const csrf = await csrfToken();
  const response = await fetch(`/settings/api/drive${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const answer = await response.json().catch(() => ({})) as { error?: unknown };
    const reason = typeof answer.error === "string" && answer.error.trim() ? answer.error.trim() : null;
    throw new DriveChangeFailed(response.status, reason);
  }
}

/** What a Library folder's dialog sends: what the admin changed, and nothing when that is nothing. */
export function folderChange(editing: Extract<Editing, { kind: "folder" }>): { members?: FolderMembers; level?: FolderLevel } | null {
  const members = editing.who === "chosen" ? [...editing.chosen].sort() : editing.who;
  const was = Array.isArray(editing.was.members) ? [...editing.was.members].sort() : editing.was.members;
  const change = {
    ...(JSON.stringify(members) !== JSON.stringify(was) ? { members } : {}),
    // Admins can change it anyway: with no one else in it there is no level to choose.
    ...(editing.who !== "admins" && editing.level !== editing.was.level ? { level: editing.level } : {}),
  };
  return Object.keys(change).length ? change : null;
}

/** What the page says when a change fails: the server's reason when it gave one, in the words of what was done. */
export function changeFailedText(editing: Editing, failure: unknown,
  t: (key: string, values?: Record<string, string>) => string): string {
  const reason = failure instanceof DriveChangeFailed ? failure.reason : null;
  if (editing.kind === "deleteHome") {
    return reason ? t("deleteFailedReason", { name: editing.name, reason }) : t("deleteFailed", { name: editing.name });
  }
  return reason ? t("saveFailedReason", { reason }) : t("saveFailed");
}

function useBytes() {
  const t = useTranslations("driveAdmin");
  const locale = useLocale();
  return (value: number | null | undefined) => {
    if (value === null || value === undefined) return t("sizeUnknown");
    // The page's language's units ("Ko" in French) and digits, not the browser's.
    const units = t("units").split(",");
    let n = value, unit = 0;
    while (n >= 1000 && unit < units.length - 1) { n /= 1000; unit++; }
    return `${n.toLocaleString(locale, { maximumFractionDigits: unit === 0 || n >= 100 ? 0 : 1 })} ${units[unit]}`;
  };
}

function Meter({ used, limit }: { used: number | null; limit: number | null }) {
  if (used === null || !limit) return null;
  const share = Math.min(1, used / limit);
  return (
    <span className="block h-1.5 w-28 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <span className={`block h-full ${share >= 0.9 ? "bg-amber-600" : "bg-primary"}`} style={{ width: `${Math.max(share * 100, used > 0 ? 2 : 0)}%` }} />
    </span>
  );
}

/** Picks a limit: one of LIMITS or none; the current one stays offered when it is another size. */
function LimitPicker({ value, onChange, id, used = null, required = false }: {
  value: number | null; onChange: (value: number | null) => void; id: string;
  /** What the Home holds now: smaller sizes are shown but can't be picked. */
  used?: number | null; required?: boolean;
}) {
  const t = useTranslations("driveAdmin");
  const format = useBytes();
  const options = [...new Set([...LIMITS.map(size => size * GB), ...(value ? [value] : [])])].sort((a, b) => a - b);
  return (
    <select id={id} className="h-10 w-full rounded-md border border-input bg-background px-3 text-[15px]"
      value={value === null ? "none" : String(value)} onChange={event => onChange(event.target.value === "none" ? null : Number(event.target.value))}>
      {!required && <option value="none">{t("noLimit")}</option>}
      {options.map(size => (
        <option key={size} value={String(size)} disabled={used !== null && size < used && size !== value}>{format(size)}</option>
      ))}
    </select>
  );
}

/** The people of the box, each to tick. */
function PeoplePicker({ people, chosen, onChange }: { people: DriveOverview["people"]; chosen: string[]; onChange: (chosen: string[]) => void }) {
  return (
    <ul className="ml-7 space-y-1">
      {people.map(person => (
        <li key={person.id}>
          <label className="flex min-h-10 items-center gap-3 text-[15px]">
            <input type="checkbox" checked={chosen.includes(person.id)}
              onChange={event => onChange(event.target.checked ? [...chosen, person.id] : chosen.filter(id => id !== person.id))} />
            {person.name || person.username}
          </label>
        </li>
      ))}
    </ul>
  );
}

type Editing =
  | { kind: "backup"; enabled: boolean; limit: number }
  | { kind: "deleteBackup"; person: string; name: string }
  | { kind: "limit"; person: string; name: string; value: number | null; used: number | null }
  | { kind: "default"; value: number | null }
  | { kind: "members"; group: string; everyone: boolean; chosen: string[] }
  | { kind: "folder"; id: string; name: string; who: "everyone" | "admins" | "chosen"; chosen: string[]; level: FolderLevel;
    /** As it was when it was opened: only what changed is sent, the rest keeps following its default. */
    was: { members: FolderMembers; level: FolderLevel } }
  | { kind: "deleteHome"; person: string; name: string };

/**
 * Settings → Drive: how much space each person's Home has (and new people get), who can see each Library folder and
 * who can change it, and who may use each other shared folder in Drive. Admins see sizes and names, never what is in anyone's files: Drive's API gives them nothing more.
 */
export function DriveAdminClient() {
  const t = useTranslations("driveAdmin");
  const locale = useLocale();
  const format = useBytes();
  const [data, setData] = useState<DriveOverview | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed">("loading");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [switching, setSwitching] = useState<string | null>(null);

  const request = useRef(0);
  const diskRefreshes = useRef(0);
  const [looked, setLooked] = useState(0);
  // `quiet`: a look in the background; one that fails keeps what is shown.
  const load = useCallback(async (quiet = false) => {
    const id = ++request.current;
    try {
      const response = await fetch("/settings/api/drive", { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      const overview = await response.json() as DriveOverview;
      if (id !== request.current) return;
      setData(overview);
      setPhase("ready");
    } catch {
      if (id === request.current && !quiet) setPhase("failed");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const nameOf = (id: string) => {
    const person = data?.people.find(entry => entry.id === id);
    return person ? person.name || person.username : id;
  };
  const list = (words: string[]) => new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(words);
  // Someone on a list who was removed since is not in the picker: a list of only them is nobody.
  const anyHere = (chosen: string[]) => !!data?.people.some(person => chosen.includes(person.id));
  const membersLine = (members: FolderMembers) => {
    if (members === "everyone") return t("everyone");
    if (members === "admins") return t("adminsOnly");
    // Someone chosen who can't use Drive any more has no name here, and doesn't see it.
    const here = members.filter(id => data?.people.some(person => person.id === id));
    return here.length ? list(here.map(nameOf)) : t("nobody");
  };
  const named = (names: Names | undefined, fallback: string) => names?.[locale] || names?.en || fallback;
  const spaces = data?.shared.filter(space => space.folders?.length) ?? [];
  const plain = data?.shared.filter(space => !space.folders?.length) ?? [];

  async function save() {
    if (!editing) return;
    setBusy(true);
    setError("");
    try {
      if (editing.kind === "backup") {
        await driveChange("/time-machine", "PATCH", { enabled: editing.enabled, limit_bytes: editing.limit });
        diskRefreshes.current = 0;
        setNotice(t("backupSaved"));
      } else if (editing.kind === "deleteBackup") {
        await driveChange(`/time-machine?person=${encodeURIComponent(editing.person)}`, "DELETE");
        setNotice(t("backupDeleted", { name: editing.name }));
      } else if (editing.kind === "limit") {
        await driveChange(`/homes/${encodeURIComponent(editing.person)}`, "PATCH", { limitBytes: editing.value });
        setNotice(t("limitSaved", { name: editing.name }));
      } else if (editing.kind === "default") {
        await driveChange("", "PATCH", { defaultHomeLimitBytes: editing.value });
        setNotice(t("defaultSaved"));
      } else if (editing.kind === "members") {
        await driveChange(`/shared/${encodeURIComponent(editing.group)}`, "PATCH",
          { members: editing.everyone ? "everyone" : editing.chosen });
        setNotice(t("membersSaved", { folder: editing.group }));
      } else if (editing.kind === "folder") {
        const change = folderChange(editing);
        if (change) {
          await driveChange(`/folders/${encodeURIComponent(editing.id)}`, "PATCH", change);
          setNotice(t("folderSaved", { folder: editing.name }));
        }
      } else {
        await driveChange(`/homes/${encodeURIComponent(editing.person)}`, "DELETE");
        setNotice(t("homeDeleted", { name: editing.name }));
      }
      setEditing(null);
      await load();
    } catch (failure) {
      setError(changeFailedText(editing, failure, t));
    } finally {
      setBusy(false);
    }
  }

  const backup = data?.time_machine;
  // The disks a new limit is for, and the free space of the fullest storage location they could fill together.
  const here = backup?.disks.filter(disk => data?.people.some(person => person.id === disk.person)) ?? [];
  const tightRoom = (limit: number) => (backup?.rooms ?? []).filter(room => limit * room.people - room.used > room.free)
    .reduce<number | null>((least, room) => least === null || room.free < least ? room.free : least, null);
  // Saving queues the keeper. Follow actual mounts, even on a second change
  // with the same notice or when the page opened while a disk was detaching.
  const waitingForDisks = backup?.enabled
    ? data?.people.some(person => !backup.disks.some(d => d.person === person.id && (d.mounted || d.available === false)))
    : backup?.disks.some(d => d.mounted);
  useEffect(() => {
    if (phase !== "ready" || !waitingForDisks || busy || diskRefreshes.current >= 12) return;
    const refresh = setTimeout(() => { diskRefreshes.current++; void load(true).finally(() => setLooked(count => count + 1)); }, 5000);
    return () => clearTimeout(refresh);
  }, [waitingForDisks, phase, data, busy, looked, load]);

  /** An app's switch under Open with: shown as chosen at once, put back when it couldn't be saved. */
  async function offer(app: string, name: string, on: boolean) {
    const show = (value: boolean) => setData(current => current && { ...current,
      openWith: current.openWith?.map(row => row.app === app ? { ...row, on: value } : row) });
    setError("");
    setNotice("");
    setSwitching(app);
    show(on);
    try {
      await driveChange(`/open-with/${encodeURIComponent(app)}`, "PATCH", { on });
      setNotice(t(on ? "openWithOn" : "openWithOff", { app: name }));
    } catch (failure) {
      show(!on);
      const reason = failure instanceof DriveChangeFailed ? failure.reason : null;
      setError(reason ? t("saveFailedReason", { reason }) : t("saveFailed"));
    } finally {
      setSwitching(null);
    }
  }

  const active = data?.homes.filter(home => home.state === "active") ?? [];
  const kept = data?.homes.filter(home => home.state !== "active") ?? [];

  return (
    <div className="space-y-6">
      <PageHeader title={t("title")} description={t("description")} />
      <p className="flex items-start gap-2.5 text-sm">
        <EyeOff className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span>{t("privacy")}</span>
      </p>

      {phase === "loading" && <div className="flex justify-center py-12"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>}
      {phase === "failed" && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-[.875rem] border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          <span>{t("loadFailed")}</span>
          <Button size="sm" variant="outline" onClick={() => { setPhase("loading"); void load(); }}>{t("retry")}</Button>
        </div>
      )}
      {error && !editing && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}

      {phase === "ready" && data && (
        <>
          <section aria-labelledby="drive-people-heading">
            <h2 id="drive-people-heading" className="mb-3 text-[15px] font-semibold">{t("people")}</h2>
            {!active.length ? <p className="text-sm text-muted-foreground">{t("noHomes")}</p> : (
              <ul className="settings-group">
                {active.map(home => {
                  const name = home.name || home.username;
                  const nearlyFull = !!home.limitBytes && home.usedBytes !== null && home.usedBytes / home.limitBytes >= 0.9;
                  return (
                    <li key={home.person} className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-medium">{name}</p>
                        <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground tabular-nums">
                          {home.available === false ? <span className="text-destructive">{t("notConnected")}</span> : <>
                            <Meter used={home.usedBytes} limit={home.limitBytes} />
                            <span>{home.limitBytes
                              ? t("usedOf", { used: format(home.usedBytes), limit: format(home.limitBytes) })
                              : t("usedNoLimit", { used: format(home.usedBytes) })}</span>
                          </>}
                          {nearlyFull && <span className="font-medium text-amber-700 dark:text-amber-400">{t("nearlyFull")}</span>}
                        </p>
                      </div>
                      {home.available !== false && <Button variant="ghost" size="sm" aria-label={t("changeNamed", { name })}
                        onClick={() => { setError(""); setEditing({ kind: "limit", person: home.person, name, value: home.limitBytes, used: home.usedBytes }); }}>
                        {t("change")}</Button>}
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 px-1 text-sm">
              <span className="text-muted-foreground">{t("defaultLine", { limit: data.defaultHomeLimitBytes ? format(data.defaultHomeLimitBytes) : t("noLimit") })}</span>
              <Button variant="ghost" size="sm" onClick={() => { setError(""); setEditing({ kind: "default", value: data.defaultHomeLimitBytes }); }}>{t("change")}</Button>
            </div>
          </section>

          {kept.length > 0 && (
            <section aria-labelledby="drive-kept-heading">
              <h2 id="drive-kept-heading" className="mb-1 text-[15px] font-semibold">{t("keptHeading")}</h2>
              <p className="mb-3 text-sm text-muted-foreground">{t("keptDescription")}</p>
              <ul className="settings-group">
                {kept.map(home => {
                  const name = home.name || home.username;
                  return (
                    <li key={home.person} className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-medium">{name}</p>
                        <p className="text-[13px] text-muted-foreground tabular-nums">{t(`state.${home.state}`)}{home.available !== false && <>, {format(home.usedBytes)}</>}</p>
                        {home.available === false && <p className="text-[13px] text-destructive">{t("notConnected")}</p>}
                      </div>
                      {home.available !== false && <Button variant="ghost" size="sm" className="text-destructive" aria-label={t("deleteHomeNamed", { name })}
                        onClick={() => { setError(""); setEditing({ kind: "deleteHome", person: home.person, name }); }}>{t("deleteHome")}</Button>}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {backup && (
            <section aria-labelledby="drive-backups">
              <h2 id="drive-backups" className="mb-2 text-[15px] font-semibold">{t("backupTitle")}</h2>
              <p className="mb-3 text-sm text-muted-foreground">{t("backupHint")}</p>
              <ul className="settings-group">
                <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                  <span className="text-[15px]">{backup.enabled ? t("backupOn", { limit: format(backup.limit_bytes) }) : t("backupOff")}</span>
                  <Button variant="ghost" size="sm" aria-label={t("backupChange")}
                    onClick={() => { setError(""); setEditing({ kind: "backup", enabled: backup.enabled, limit: backup.limit_bytes }); }}>
                    {t("change")}
                  </Button>
                </li>
                {backup.disks.map(disk => (
                  <li key={disk.person} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-[15px] font-medium">{disk.name}</p>
                      {disk.available === false ? <p className="text-[13px] text-destructive">{t("notConnected")}</p>
                        : <p className="text-sm tabular-nums text-muted-foreground">{format(disk.used)}</p>}
                    </div>
                    {disk.available !== false && (!backup.enabled || !data.people.some(person => person.id === disk.person)) && (disk.mounted ? <span className="text-sm text-muted-foreground">{t("backupStopping")}</span> :
                      <Button variant="ghost" size="sm" className="text-destructive"
                        onClick={() => { setError(""); setEditing({ kind: "deleteBackup", person: disk.person, name: disk.name }); }}>
                        {t("backupDelete")}
                      </Button>)}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section aria-labelledby="drive-shared-heading">
            <h2 id="drive-shared-heading" className="mb-1 text-[15px] font-semibold">{t("library")}</h2>
            <p className="mb-3 text-sm text-muted-foreground">{t("libraryDescription")}</p>
            {!data.shared.length && <p className="text-sm text-muted-foreground">{t("noLibrary")}</p>}
            <div className="space-y-5">
              {spaces.map(space => {
                const name = named(space.names, space.group);
                return (
                  <div key={space.group}>
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 px-1">
                      <h3 className="text-sm font-medium">{name}</h3>
                      {space.available === false ? <span className="text-[13px] text-destructive">{t("spaceNotConnected")}</span>
                        : <span className="text-[13px] text-muted-foreground tabular-nums">{format(space.sizeBytes)}</span>}
                    </div>
                    <ul className="settings-group">
                      {space.folders!.map(folder => {
                        const title = named(folder.names, folder.id);
                        return (
                          <li key={folder.id} className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-[15px] font-medium">{title}</p>
                              <p className="text-[13px] text-muted-foreground">
                                {folder.members === "admins" ? membersLine(folder.members)
                                  : t("libraryLine", { people: membersLine(folder.members), level: t(folder.level === "view" ? "canView" : "canEdit") })}
                                {folder.apps.length > 0 && <>, {t("usedBy", { apps: list(folder.apps) })}</>}
                              </p>
                            </div>
                            <Button variant="ghost" size="sm" aria-label={t("manageNamed", { folder: title })}
                              onClick={() => {
                                setError("");
                                setEditing({ kind: "folder", id: folder.id, name: title, level: folder.level,
                                  who: Array.isArray(folder.members) ? "chosen" : folder.members,
                                  chosen: Array.isArray(folder.members) ? folder.members
                                    : folder.members === "everyone" ? data.people.map(person => person.id) : [],
                                  was: { members: folder.members, level: folder.level } });
                              }}>{t("manage")}</Button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
              {plain.length > 0 && (
                <div>
                  {spaces.length > 0 && <h3 className="mb-2 px-1 text-sm font-medium">{t("shared")}</h3>}
                  <ul className="settings-group">
                    {plain.map(folder => (
                      <li key={folder.group} className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[15px] font-medium">{folder.group}</p>
                          <p className="text-[13px] text-muted-foreground">
                            {folder.available === false ? membersLine(folder.members)
                              : t("folderLine", { people: membersLine(folder.members), size: format(folder.sizeBytes) })}
                            {folder.apps.length > 0 && <>, {t("usedBy", { apps: list(folder.apps) })}</>}
                          </p>
                          {folder.available === false && <p className="text-[13px] text-destructive">{t("notConnected")}</p>}
                        </div>
                        <Button variant="ghost" size="sm" aria-label={t("manageNamed", { folder: folder.group })}
                          onClick={() => {
                            setError("");
                            setEditing({ kind: "members", group: folder.group, everyone: folder.members === "everyone",
                              chosen: folder.members === "everyone" ? data.people.map(person => person.id) : folder.members });
                          }}>{t("manage")}</Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
            <p className="mt-3 px-1 text-sm text-muted-foreground">{t("sharedFoot")}</p>
          </section>

          {data.versions && (
            <DriveVersionsSection versions={data.versions} format={format}
              nameOf={group => named(data.shared.find(space => space.group === group)?.names, group)}
              change={body => driveChange("/versions", "PATCH", body)}
              onChanged={async text => { setNotice(text); await load(); }} />
          )}

          <section aria-labelledby="drive-open-heading">
            <h2 id="drive-open-heading" className="mb-1 text-[15px] font-semibold">{t("openWith")}</h2>
            <p className="mb-3 text-sm text-muted-foreground">{t("openWithDescription")}</p>
            {!data.openWith?.length ? <p className="text-sm text-muted-foreground">{t("noOpenWith")}</p> : (
              <ul className="settings-group">
                {data.openWith.map(row => (
                  <li key={row.app} className="flex min-h-[3.25rem] min-w-0 items-center gap-x-4 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] font-medium">{row.name}</p>
                      <p className="line-clamp-2 break-words text-[13px] text-muted-foreground">
                        {[...(row.office ? [t("openWithOffice")] : []), ...(row.types.length
                          ? [t("openWithTypes", { types: row.types.map(type => `.${type}`).join(", ") })] : [])].join(". ")}
                      </p>
                    </div>
                    <Switch checked={row.on} disabled={switching !== null} aria-label={t("openWithNamed", { app: row.name })}
                      onCheckedChange={on => void offer(row.app, row.name, on)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      <ConfirmDialog
        open={!!editing}
        title={editing?.kind === "backup" ? t("backupTitle")
          : editing?.kind === "deleteBackup" ? t("backupDelete")
          : editing?.kind === "limit" ? t("limitTitle", { name: editing.name })
          : editing?.kind === "default" ? t("defaultTitle")
            : editing?.kind === "members" ? t("membersTitle", { folder: editing.group })
              : editing?.kind === "folder" ? t("folderTitle", { folder: editing.name })
              : editing?.kind === "deleteHome" ? t("deleteHomeTitle", { name: editing.name }) : ""}
        description={editing?.kind === "deleteBackup" ? t("backupConfirm", { name: editing.name }) : editing?.kind === "deleteHome" ? t("deleteHomeDescription") : undefined}
        confirmLabel={editing?.kind === "deleteBackup" ? t("backupDelete") : editing?.kind === "deleteHome" ? t("deleteHome") : t("save")}
        cancelLabel={t("cancel")}
        destructive={editing?.kind === "deleteHome" || editing?.kind === "deleteBackup"}
        confirmDisabled={busy || (editing?.kind === "members" && !editing.everyone && !anyHere(editing.chosen))
          || (editing?.kind === "folder" && editing.who === "chosen" && !anyHere(editing.chosen))}
        onConfirm={() => void save()}
        onCancel={() => { if (!busy) setEditing(null); }}
      >
        {editing?.kind === "backup" && (
          <div className="space-y-3">
            <label className="flex min-h-10 items-center gap-3 text-[15px]">
              <input type="checkbox" checked={editing.enabled} onChange={event => setEditing({ ...editing, enabled: event.target.checked })} />
              {t("backupEnable")}
            </label>
            {editing.enabled && <>
              <label htmlFor="backup-limit" className="block text-sm font-medium">{t("backupLimit")}</label>
              <LimitPicker id="backup-limit" required value={editing.limit} used={Math.max(0, ...here.map(d => d.used ?? 0))}
                onChange={value => { if (value) setEditing({ ...editing, limit: value }); }} />
              {tightRoom(editing.limit) !== null && <p className="text-sm">{t("backupRoom", { free: format(tightRoom(editing.limit)) })}</p>}
            </>}
            <p className="text-sm text-muted-foreground">{t("backupHint")}</p>
          </div>
        )}
        {(editing?.kind === "limit" || editing?.kind === "default") && (
          <div className="space-y-2">
            <label htmlFor="drive-limit" className="block text-sm font-medium">{t("limitLabel")}</label>
            <LimitPicker id="drive-limit" value={editing.value} used={editing.kind === "limit" ? editing.used : null}
              onChange={value => setEditing({ ...editing, value })} />
            <p className="text-sm text-muted-foreground">{editing.kind === "limit" ? t("limitHint") : t("defaultHint")}</p>
          </div>
        )}
        {editing?.kind === "members" && (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-medium">{t("whoLabel")}</legend>
            <label className="flex min-h-10 items-center gap-3 text-[15px]">
              <input type="radio" name="drive-members" checked={editing.everyone} onChange={() => setEditing({ ...editing, everyone: true })} />
              {t("everyoneOption")}
            </label>
            <label className="flex min-h-10 items-center gap-3 text-[15px]">
              <input type="radio" name="drive-members" checked={!editing.everyone} onChange={() => setEditing({ ...editing, everyone: false })} />
              {t("chosenOption")}
            </label>
            {!editing.everyone && <PeoplePicker people={data?.people ?? []} chosen={editing.chosen}
              onChange={chosen => setEditing({ ...editing, chosen })} />}
            <p className="text-sm text-muted-foreground">{t("membersHint")}</p>
          </fieldset>
        )}
        {editing?.kind === "folder" && (
          <>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">{t("whoSeesLabel")}</legend>
              {(["everyone", "admins", "chosen"] as const).map(who => (
                <label key={who} className="flex min-h-10 items-center gap-3 text-[15px]">
                  <input type="radio" name="drive-folder-who" checked={editing.who === who} onChange={() => setEditing({ ...editing, who })} />
                  {t(who === "everyone" ? "everyoneHome" : who === "admins" ? "adminsOnly" : "chosenPeople")}
                </label>
              ))}
              {editing.who === "chosen" && <PeoplePicker people={data?.people ?? []} chosen={editing.chosen}
                onChange={chosen => setEditing({ ...editing, chosen })} />}
            </fieldset>
            {editing.who !== "admins" && (
              <fieldset className="space-y-2">
                <legend className="mb-1 text-sm font-medium">{t("levelLabel")}</legend>
                {(["view", "edit"] as const).map(level => (
                  <label key={level} className="flex min-h-10 items-center gap-3 text-[15px]">
                    <input type="radio" name="drive-folder-level" checked={editing.level === level} onChange={() => setEditing({ ...editing, level })} />
                    {t(level === "view" ? "levelView" : "levelEdit")}
                  </label>
                ))}
                <p className="text-sm text-muted-foreground">{t("levelHint")}</p>
              </fieldset>
            )}
          </>
        )}
        {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      </ConfirmDialog>
    </div>
  );
}
