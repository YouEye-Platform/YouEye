"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { csrfToken } from "@/components/keys-access/agent-access-shared";
import { driveChangeFailed } from "@/lib/drive/refusals";
import type { FolderNames } from "@/lib/market/household-dictionary";
import { nameIn, namesIn } from "@/lib/market/household-lines";

export type FolderMembers = "everyone" | "admins" | string[];
export type FolderLevel = "view" | "edit";
export type Names = Partial<Record<string, string>>;
export interface LibraryFolder { id: string; names: Names; members: FolderMembers; level: FolderLevel; apps: string[] }
/** A shared folder as Drive's settings list it. */
export interface SharedSpace {
  group: string; members: "everyone" | string[]; sizeBytes: number | null; apps: string[]; available?: boolean;
  /** A space of the Library: its names, and its folders. */
  names?: Names; folders?: LibraryFolder[];
}

interface HouseholdAccess {
  state: "ready" | "running" | "pending" | "remove-pending" | "waiting" | "failed" | "removing" | "off" | "unavailable";
  files?: number;
  error?: string;
}

/** A shared folder as GET /settings/api/shared-folders has it: what uses it, and whether its apps have their access. */
export interface FolderUse {
  name: string;
  sizeBytes: number | null;
  apps: string[];
  keptBy: string[];
  mountedBy: string[];
  householdAccess?: HouseholdAccess;
  /** false: on storage that isn't connected; its size is not known then and it can't be deleted. */
  available?: boolean;
  /** A space of the household folders (Media, Personal), with its folders; absent for a plain shared folder. */
  space?: { names: FolderNames; folders: { kind: string; names: FolderNames }[] };
}

/** While a pass over a folder's files runs, the list is read again this often. */
const ACCESS_REFRESH_MS = 5_000;

/** What uses each shared folder; null when that can't be read. */
export async function readFolderUse(): Promise<FolderUse[] | null> {
  try {
    const response = await fetch("/settings/api/shared-folders", { cache: "no-store" });
    const body = response.ok ? await response.json() as { folders?: unknown } : null;
    return Array.isArray(body?.folders) ? body.folders as FolderUse[] : null;
  } catch {
    return null;
  }
}

/** Deletes a shared folder nothing uses, with its files. The server checks again; a refusal is thrown with its reason. */
export async function deleteSharedFolder(name: string): Promise<void> {
  const csrf = await csrfToken();
  const response = await fetch("/settings/api/shared-folders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify({ action: "delete", name, confirm: true }),
  });
  if (!response.ok) throw await driveChangeFailed(response);
}

/** What uses the shared folders, read apart from Drive's own settings: it is there while Drive doesn't answer. */
export function useFolderUse(): { folders: FolderUse[] | null; loaded: boolean; reload: () => Promise<void> } {
  const [state, setState] = useState<{ folders: FolderUse[] | null; loaded: boolean }>({ folders: null, loaded: false });
  const request = useRef(0);
  const reload = useCallback(async () => {
    const id = ++request.current;
    const folders = await readFolderUse();
    if (id === request.current) setState({ folders, loaded: true });
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const passRunning = state.folders?.some(folder => folder.householdAccess?.state === "running" || folder.householdAccess?.state === "removing");
  useEffect(() => {
    if (!passRunning) return;
    const timer = setTimeout(() => { void reload(); }, ACCESS_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [passRunning, state, reload]);
  return { ...state, reload };
}

/** Nothing uses it and its storage is there: the only folder that gets Delete. */
export function canDelete(folder: FolderUse | undefined): folder is FolderUse {
  return !!folder && folder.available !== false && !folder.apps.length && !folder.mountedBy.length && !folder.keptBy.length;
}

/** What the page asks to delete: the folder, by the name shown, with the folders in it. */
export interface FolderToDelete { group: string; name: string; sizeBytes: number | null; folders: string }

/**
 * Settings → Drive → Library: each folder with who may use it (Manage), what uses it, and Delete once nothing does. A
 * space of the household folders is a group with its folders, and is deleted as a whole. `shared` is Drive's list; null
 * while Drive's settings can't be read, when the folders are listed from `use` alone, still with Delete.
 */
export function DriveLibrarySection({ shared, use, useLoaded, format, membersLine, onManageFolder, onManageShared, onDelete, onRetry }: {
  shared: SharedSpace[] | null;
  use: FolderUse[] | null;
  useLoaded: boolean;
  format: (bytes: number | null | undefined) => string;
  membersLine: (members: FolderMembers) => string;
  onManageFolder: (folder: LibraryFolder, title: string) => void;
  onManageShared: (space: SharedSpace) => void;
  onDelete: (folder: FolderToDelete) => void;
  onRetry: () => void;
}) {
  const t = useTranslations("driveAdmin");
  const household = useTranslations("householdFolders");
  const locale = useLocale();
  const heading = useRef<HTMLHeadingElement>(null);
  // The old address of this list (Settings → Apps → Shared folders) leads here; the section is there only once it's read.
  useEffect(() => {
    if (window.location.hash === "#shared-folders") heading.current?.scrollIntoView({ block: "start" });
  }, []);

  const list = (words: string[]) => new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(words);
  const named = (names: Names | undefined, fallback: string) => names?.[locale] || names?.en || fallback;
  const usageOf = (group: string) => use?.find(folder => folder.name === group);
  const size = (bytes: number | null) => bytes === 0 ? t("folderEmpty") : format(bytes);

  /** By what or why a folder is kept; `apps`: the names of the apps Drive knows for it. */
  const usageLine = (folder: FolderUse | undefined, apps: string[] = []) => {
    const users = [...(apps.length ? apps : folder?.apps ?? []), ...folder?.mountedBy ?? []];
    if (users.length) return t("usedBy", { apps: list(users) });
    if (!folder) return "";
    return folder.keptBy.length ? t("folderKeptBy", { apps: list(folder.keptBy) }) : t("folderUnused");
  };
  /** Whether the apps have their access to a folder's files, said only while they don't. */
  const accessLine = (folder: FolderUse | undefined) => {
    const access = folder?.householdAccess;
    switch (access?.state) {
      case "running": return t("accessRunning", { files: access.files ?? 0 });
      case "removing": return t("accessRemoving", { files: access.files ?? 0 });
      case "pending": return t("accessPending");
      case "remove-pending": return t("accessRemovePending");
      case "waiting": return t("accessWaiting");
      case "failed": return t("accessFailed", { error: access.error ?? "" });
      case "off": return t("accessOff");
      case "unavailable": return t("accessUnavailable");
      default: return "";
    }
  };
  const access = (folder: FolderUse | undefined) => {
    const line = accessLine(folder);
    return line && <p className={`text-[13px] [overflow-wrap:anywhere] ${folder?.householdAccess?.state === "failed" ? "text-destructive" : "text-muted-foreground"}`}>{line}</p>;
  };
  const inside = (folder: FolderUse) => folder.space?.folders.length ? namesIn(folder.space.folders.map(entry => entry.names), locale) : "";
  const remove = (folder: FolderUse | undefined, title: string) => canDelete(folder) && (
    <Button variant="ghost" size="sm" className="text-destructive" aria-label={t("deleteFolderNamed", { folder: title })}
      onClick={() => onDelete({ group: folder.name, name: title, sizeBytes: folder.sizeBytes, folders: inside(folder) })}>{t("deleteFolder")}</Button>
  );

  const spaces = shared?.filter(space => space.folders?.length) ?? [];
  const plain = shared?.filter(space => !space.folders?.length) ?? [];
  const row = "flex min-h-[3.25rem] min-w-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5";

  return (
    <section id="shared-folders" aria-labelledby="drive-shared-heading">
      <h2 ref={heading} id="drive-shared-heading" className="mb-1 scroll-mt-20 text-[15px] font-semibold">{t("library")}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{t("libraryDescription")}</p>
      {!(shared ?? use)?.length && <p className="text-sm text-muted-foreground">{t("noLibrary")}</p>}
      <div className="space-y-5">
        {spaces.map(space => {
          const name = named(space.names, space.group);
          const folder = usageOf(space.group);
          // Said by the folders' own rows already, unless an app uses the space without any of them.
          const shown = new Set(space.folders!.flatMap(entry => entry.apps));
          const line = space.apps.length && !folder?.mountedBy.length && space.apps.every(app => shown.has(app)) ? "" : usageLine(folder, space.apps);
          return (
            <div key={space.group}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 px-1">
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-medium">{name}</h3>
                  {space.available === false && <p className="text-[13px] text-destructive">{t("spaceNotConnected")}</p>}
                  {(space.available !== false || line) && (
                    <p className="text-[13px] text-muted-foreground tabular-nums">
                      {space.available === false ? line : line ? t("sizeAndUse", { size: format(space.sizeBytes), use: line }) : format(space.sizeBytes)}
                    </p>
                  )}
                  {access(folder)}
                </div>
                {remove(folder, name)}
              </div>
              <ul className="settings-group">
                {space.folders!.map(entry => {
                  const title = named(entry.names, entry.id);
                  return (
                    <li key={entry.id} className={row}>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-medium">{title}</p>
                        <p className="text-[13px] text-muted-foreground">
                          {entry.members === "admins" ? membersLine(entry.members)
                            : t("libraryLine", { people: membersLine(entry.members), level: t(entry.level === "view" ? "canView" : "canEdit") })}
                          {entry.apps.length > 0 && <>, {t("usedBy", { apps: list(entry.apps) })}</>}
                        </p>
                      </div>
                      <Button variant="ghost" size="sm" aria-label={t("manageNamed", { folder: title })}
                        onClick={() => onManageFolder(entry, title)}>{t("manage")}</Button>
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
              {plain.map(space => {
                const folder = usageOf(space.group);
                const line = usageLine(folder, space.apps);
                return (
                  <li key={space.group} className={row}>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] font-medium">{space.group}</p>
                      <p className="text-[13px] text-muted-foreground">
                        {space.available === false ? membersLine(space.members)
                          : t("folderLine", { people: membersLine(space.members), size: format(space.sizeBytes) })}
                        {line && <>, {line}</>}
                      </p>
                      {space.available === false && <p className="text-[13px] text-destructive">{t("notConnected")}</p>}
                      {access(folder)}
                    </div>
                    <div className="flex shrink-0 items-center">
                      <Button variant="ghost" size="sm" aria-label={t("manageNamed", { folder: space.group })}
                        onClick={() => onManageShared(space)}>{t("manage")}</Button>
                      {remove(folder, space.group)}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {/* Drive's settings can't be read: the folders are there all the same, with what uses them. */}
        {!shared && !!use?.length && (
          <ul className="settings-group">
            {use.map(folder => {
              const title = folder.space ? nameIn(folder.space.names, locale) || folder.name : folder.name;
              return (
                <li key={folder.name} className={row}>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-medium">{title}</p>
                    {inside(folder) && <p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{household("spaceFolders", { folders: inside(folder) })}</p>}
                    <p className="text-[13px] text-muted-foreground tabular-nums">
                      {folder.available === false ? usageLine(folder) : t("sizeAndUse", { size: size(folder.sizeBytes), use: usageLine(folder) })}
                    </p>
                    {folder.available === false && <p className="text-[13px] text-destructive">{t("notConnected")}</p>}
                    {access(folder)}
                  </div>
                  {remove(folder, title)}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {useLoaded && !use && !!shared?.length && (
        <div role="alert" className="mt-3 flex flex-wrap items-center justify-between gap-3 px-1 text-sm text-destructive">
          <span>{t("useUnread")}</span>
          <Button size="sm" variant="outline" onClick={onRetry}>{t("retry")}</Button>
        </div>
      )}
      {!!(shared ?? use)?.length && <p className="mt-3 px-1 text-sm text-muted-foreground">{t("sharedFoot")}</p>}
    </section>
  );
}
