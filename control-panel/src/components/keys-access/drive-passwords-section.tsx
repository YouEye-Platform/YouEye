"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { HardDrive, Loader2, Plus } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { CopyLine, csrfToken, useLastUsed } from "./agent-access-shared";

/** One device password as Drive lists it (GET /settings/api/drive/devices). */
interface DriveDeviceView {
  id: string;
  name: string;
  login: string;
  createdAt: string;
  lastUsedAt?: string;
}

interface MyDriveView {
  available: boolean;
  smbAddress: string | null;
  davAddress: string | null;
  devices: DriveDeviceView[];
}

/** A change the Control Panel refused: its status and, when the answer said why, the reason. */
export class DriveRequestFailed extends Error {
  constructor(readonly status: number, readonly reason: string | null) {
    super(reason ?? String(status));
  }
}

/** A change to /settings/api/drive/devices…; throws DriveRequestFailed with the answer's status and reason. */
export async function driveRequest<T>(path: string, method: "POST" | "DELETE", body?: unknown): Promise<T> {
  const csrf = await csrfToken();
  const response = await fetch(`/settings/api/drive/devices${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json().catch(() => ({})) as { error?: unknown };
  if (!response.ok) {
    const reason = typeof answer.error === "string" && answer.error.trim() ? answer.error.trim() : null;
    throw new DriveRequestFailed(response.status, reason);
  }
  return answer as T;
}

type Translate = (key: string, values?: Record<string, string>) => string;

/** What the form says when a new password failed: Drive not running, else the reason when the answer gave one. */
export function makeFailedText(failure: unknown, t: Translate): string {
  if (!(failure instanceof DriveRequestFailed)) return t("makeFailed");
  if (failure.status === 503) return t("starting");
  return failure.reason ? t("makeFailedReason", { reason: failure.reason }) : t("makeFailed");
}

/**
 * After a Remove that failed: what to say, and whether the list is read again. 404: the password is already gone (in
 * another tab), so the list just loses it. 500: Drive took it out of use but couldn't save that, so the list shows
 * whether it is still there, with the reason.
 */
export function revokeFailure(failure: unknown, t: Translate): { reload: boolean; error: string } {
  if (!(failure instanceof DriveRequestFailed)) return { reload: false, error: t("revokeFailed") };
  if (failure.status === 404) return { reload: true, error: "" };
  const error = failure.reason ? t("revokeFailedReason", { reason: failure.reason }) : t("revokeFailed");
  return { reload: failure.status >= 500 && failure.status !== 503, error };
}

/** `smb://host/share` as File Explorer writes it: `\\host\share`. */
function windowsPath(smb: string): string {
  return `\\\\${smb.replace(/^smb:\/\//, "").replace(/\//g, "\\")}`;
}

/**
 * Settings → Keys and access → Drive passwords: one password per computer, phone or app that opens the person's Drive
 * folders over the network (SMB or WebDAV), where the YouEye sign-in page can't open. Each device signs in with its
 * own user name (`username~n`), so removing one ends that device's connections and no other. The password is shown
 * once; Drive keeps only its hashes.
 */
export function DrivePasswordsSection() {
  const t = useTranslations("driveAccess");
  const lastUsed = useLastUsed();
  const [data, setData] = useState<MyDriveView | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "starting" | "failed">("loading");
  const [making, setMaking] = useState(false);
  const [made, setMade] = useState<{ name: string; login: string; password: string } | null>(null);
  const [revoking, setRevoking] = useState<DriveDeviceView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/settings/api/drive/devices", { cache: "no-store" });
      if (response.status === 503) {
        setPhase("starting");
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      setData(await response.json() as MyDriveView);
      setPhase("ready");
    } catch {
      setPhase("failed");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    setError("");
    try {
      await driveRequest(`/${encodeURIComponent(revoking.id)}`, "DELETE");
      setRevoking(null);
      await load();
    } catch (failure) {
      const outcome = revokeFailure(failure, t);
      setRevoking(null);
      setError(outcome.error);
      if (outcome.reload) await load();
    } finally {
      setBusy(false);
    }
  }

  const canMake = phase === "ready" && data?.available === true;

  return (
    <section aria-labelledby="drive-passwords-heading">
      <div className="mb-2 flex items-center justify-between gap-3 px-1">
        <h2 id="drive-passwords-heading" className="text-[15px] font-semibold">{t("title")}</h2>
        {canMake && !making && !made && (
          <Button size="sm" variant="outline" onClick={() => setMaking(true)}>
            <Plus className="size-4" aria-hidden="true" />{t("newPassword")}
          </Button>
        )}
      </div>
      <p className="mb-3 px-1 text-sm text-muted-foreground">{t("description")}</p>

      {error && <Alert variant="destructive" className="mb-3"><AlertDescription>{error}</AlertDescription></Alert>}

      {made && data && (
        <div className="mb-4 space-y-2 rounded-[.875rem] border border-primary/40 bg-primary/5 p-4" role="status">
          <p className="text-[15px] font-medium">{t("madeTitle", { name: made.name })}</p>
          <p className="text-[13px] font-semibold">{t("userName")}</p>
          <CopyLine value={made.login} label={t("userName")} />
          <p className="text-[13px] font-semibold">{t("password")}</p>
          <CopyLine value={made.password} label={t("password")} />
          <p className="text-sm text-muted-foreground">{t("shownOnce")}</p>
          <p className="text-sm text-muted-foreground">{t("howToConnect")}</p>
          <Button size="sm" onClick={() => setMade(null)}>{t("done")}</Button>
        </div>
      )}

      {making && (
        <NewDeviceForm
          onCancel={() => setMaking(false)}
          onMade={async result => { setMaking(false); setMade(result); await load(); }}
        />
      )}

      {phase === "failed" && !data ? (
        <Alert variant="destructive"><AlertDescription>{t("loadFailed")}</AlertDescription></Alert>
      ) : phase === "starting" && !data ? (
        <p className="rounded-[.875rem] border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">{t("starting")}</p>
      ) : phase === "loading" && !data ? (
        <div className="flex items-center gap-2 px-1 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />{t("loading")}</div>
      ) : data && !data.available ? (
        <p className="rounded-[.875rem] border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">{t("settingUp")}</p>
      ) : data ? (
        <>
          {data.devices.length === 0 ? (
            !making && !made && <p className="rounded-[.875rem] border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">{t("empty")}</p>
          ) : (
            <ul className="settings-group">
              {data.devices.map(device => (
                <li key={device.id} className="flex min-h-[3.75rem] min-w-0 items-center gap-3.5 px-4 py-2.5">
                  <span className="settings-row-icon" aria-hidden="true"><HardDrive className="size-[18px]" /></span>
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-medium">{device.name}</span>
                    <div className="mt-0.5 text-xs text-muted-foreground">
                      <span className="block truncate">{t("signsInAs", { login: device.login })}</span>
                      <span className="block">{lastUsed(device.lastUsedAt ?? null)}</span>
                    </div>
                  </div>
                  <Button variant="ghost" size="sm" className="shrink-0 text-destructive [@media(pointer:coarse)]:min-h-11" onClick={() => setRevoking(device)} disabled={busy}>
                    {t("remove")}<span className="sr-only"> {device.name}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {data.smbAddress && data.davAddress ? (
            <div className="mt-3 space-y-2 px-1">
              <p className="text-[13px] font-semibold">{t("addresses")}</p>
              <p className="text-xs text-muted-foreground">{t("smbHint")}</p>
              <CopyLine value={data.smbAddress} label={t("smbHint")} />
              <p className="text-xs text-muted-foreground">{t("windowsHint")}</p>
              <CopyLine value={windowsPath(data.smbAddress)} label={t("windowsHint")} />
              <p className="text-xs text-muted-foreground">{t("davHint")}</p>
              <CopyLine value={data.davAddress} label={t("davHint")} />
            </div>
          ) : (
            <p className="mt-3 px-1 text-xs text-muted-foreground">{t("noAddress")}</p>
          )}
        </>
      ) : null}

      <ConfirmDialog
        open={revoking !== null}
        title={t("revokeTitle", { name: revoking?.name ?? "" })}
        description={t("revokeBody")}
        confirmLabel={t("remove")}
        cancelLabel={t("cancel")}
        confirmDisabled={busy}
        destructive
        onConfirm={() => void revoke()}
        onCancel={() => { if (!busy) setRevoking(null); }}
      />
    </section>
  );
}

function NewDeviceForm({ onCancel, onMade }: {
  onCancel: () => void;
  onMade: (result: { name: string; login: string; password: string }) => Promise<void>;
}) {
  const t = useTranslations("driveAccess");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function make() {
    setBusy(true);
    setError("");
    try {
      const answer = await driveRequest<{ device: DriveDeviceView; password: string }>("", "POST", { name: name.trim() });
      await onMade({ name: answer.device.name, login: answer.device.login, password: answer.password });
    } catch (failure) {
      setError(makeFailedText(failure, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="mb-4 space-y-3 rounded-[.875rem] border p-4" onSubmit={event => { event.preventDefault(); void make(); }}>
      <div>
        <label htmlFor="drive-device-name" className="text-[13px] font-semibold">{t("deviceName")}</label>
        <Input id="drive-device-name" className="mt-1.5" value={name} maxLength={64} onChange={event => setName(event.target.value)}
          placeholder={t("deviceNamePlaceholder")} autoComplete="off" disabled={busy} autoFocus />
      </div>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || !name.trim()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}{t("make")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>{t("cancel")}</Button>
      </div>
    </form>
  );
}
