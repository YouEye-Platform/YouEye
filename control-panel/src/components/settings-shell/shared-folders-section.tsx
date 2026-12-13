"use client";

import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { AppSection, groupClass } from "./app-section";

interface HouseholdAccess {
  state: "ready" | "running" | "pending" | "remove-pending" | "waiting" | "failed" | "removing" | "off" | "unavailable";
  files?: number;
  error?: string;
}

interface SharedFolder {
  name: string;
  sizeBytes: number | null;
  apps: string[];
  keptBy: string[];
  mountedBy: string[];
  householdAccess?: HouseholdAccess;
}

/** While a household access pass runs, the list is read again this often. */
const ACCESS_REFRESH_MS = 5_000;

async function fetchSharedFolders(): Promise<SharedFolder[]> {
  const response = await fetch("/settings/api/shared-folders", { cache: "no-store" }).catch(() => null);
  const body = response?.ok ? await response.json().catch(() => ({})) : {};
  return Array.isArray(body.folders) ? body.folders as SharedFolder[] : [];
}

/**
 * Settings → Apps → Shared folders (admins): the folders several apps use, such as the household's media. Removing
 * an app never deletes one; here one no app uses can be deleted, with all its files, after a confirmation. Each shows
 * its household access: whether every app that uses it can change all its files yet.
 */
export function SharedFoldersSection() {
  const t = useTranslations("settingsApps.sharedFolders");
  const locale = useLocale();
  const [folders, setFolders] = useState<SharedFolder[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [target, setTarget] = useState<SharedFolder | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    setFolders(await fetchSharedFolders());
    setLoaded(true);
  }, []);
  useEffect(() => {
    let live = true;
    void fetchSharedFolders().then(list => { if (live) { setFolders(list); setLoaded(true); } });
    return () => { live = false; };
  }, []);
  const passRunning = folders.some(folder => folder.householdAccess?.state === "running" || folder.householdAccess?.state === "removing");
  useEffect(() => {
    if (!passRunning) return;
    const timer = setTimeout(() => { void load(); }, ACCESS_REFRESH_MS);
    return () => clearTimeout(timer);
  }, [passRunning, folders, load]);

  const access = (value: HouseholdAccess | undefined) => {
    switch (value?.state) {
      case "ready": return t("householdReady");
      case "running": return t("householdRunning", { files: value.files ?? 0 });
      case "removing": return t("householdRemoving", { files: value.files ?? 0 });
      case "pending": return t("householdPending");
      case "remove-pending": return t("householdRemovePending");
      case "waiting": return t("householdWaiting");
      case "failed": return t("householdFailed", { error: value.error ?? "" });
      case "off": return t("householdOff");
      case "unavailable": return t("householdUnavailable");
      default: return "";
    }
  };

  const size = (bytes: number | null) => {
    if (bytes === null) return t("sizeUnknown");
    if (bytes === 0) return t("empty");
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toLocaleString(locale, { maximumFractionDigits: value >= 10 || unit === 0 ? 0 : 1 })} ${units[unit]}`;
  };

  async function remove(folder: SharedFolder) {
    setTarget(null); setBusy(true); setError(""); setMessage("");
    try {
      const csrf = await fetch("/settings/api/auth/csrf", { cache: "no-store" }).then(response => response.json());
      const response = await fetch("/settings/api/shared-folders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": String(csrf.csrfToken ?? "") },
        body: JSON.stringify({ action: "delete", name: folder.name, confirm: true }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "");
      setMessage(t("deleted", { name: folder.name }));
    } catch (deleteError) {
      setError(deleteError instanceof Error && deleteError.message ? deleteError.message : t("deleteFailed"));
    } finally {
      setBusy(false);
      await load();
    }
  }

  // Only boxes with shared folders show the section.
  if (!loaded || folders.length === 0) return null;
  return (
    <AppSection id="shared-folders" title={t("title")} description={t("description")}>
      <ul className={groupClass}>
        {folders.map(folder => {
          const users = [...folder.apps, ...folder.mountedBy];
          const unused = users.length === 0 && folder.keptBy.length === 0;
          return (
            <li key={folder.name} className="flex min-w-0 items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{folder.name}</span>
                <span className="block text-xs text-muted-foreground">
                  <span className="tabular-nums">{size(folder.sizeBytes)}</span>
                  {" · "}
                  {users.length ? t("usedBy", { apps: users.join(", ") })
                    : folder.keptBy.length ? t("keptBy", { apps: folder.keptBy.join(", ") }) : t("unused")}
                </span>
                {access(folder.householdAccess) && (
                  <span className={`block text-xs ${folder.householdAccess?.state === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                    {access(folder.householdAccess)}
                  </span>
                )}
              </span>
              {unused && (
                <Button variant="outline" size="sm" className="shrink-0" disabled={busy} onClick={() => setTarget(folder)}>
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}{t("delete")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
      <ConfirmDialog
        open={Boolean(target)}
        title={t("confirmTitle", { name: target?.name ?? "" })}
        description={target ? t("confirmDescription", { name: target.name, size: size(target.sizeBytes) }) : undefined}
        confirmLabel={t("delete")}
        cancelLabel={t("cancel")}
        destructive
        onConfirm={() => { if (target) void remove(target); }}
        onCancel={() => setTarget(null)}
      />
    </AppSection>
  );
}
