"use client";
import {useLocale} from "next-intl";

import { PageHeader } from "./page-header";

import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus, ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { IDENTITY_PASSWORD_MAX_LENGTH, IDENTITY_PASSWORD_MIN_LENGTH, validateIdentityPassword } from "@/lib/identity/password-policy";

interface IdentityUser {
  pk?: string | number;
  id?: string | number;
  username: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  is_active: boolean;
  is_superuser: boolean;
  last_login: string | null;
  type?: string;
  path?: string;
  /** Set while a removal can still be undone. */
  removedAt?: string | null;
  restorableUntil?: string | null;
  removalError?: string | null;
}

/** How long a removal can be undone (`PERSON_REMOVAL_GRACE_MS` on the server). */
const REMOVAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function userId(user: IdentityUser) {
  return String(user.pk ?? user.id ?? "");
}

function initialsOf(user: IdentityUser) {
  const source = (user.name || user.username || "?").trim();
  return source
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}



/** Seconds from now to `date`, negative in the past. The clock is read outside the component body. */
function secondsFromNow(date: Date): number {
  return (date.getTime() - Date.now()) / 1000;
}

export function UsersClient() {
  const translateInterface = useInterfaceTranslations("interface");
  const settingsServer = useInterfaceTranslations("settingsServer");
  const locale = useLocale();
/** A person's username and email, as a row's second line starts. */
function whoLine(user: { username: string; email?: string }): string {
  return user.email ? `${user.username}, ${user.email}` : user.username;
}
/** "tester, t@example.test, last seen yesterday": a short phrase in words, no joined metadata. */
function presentLine(user: { username: string; email?: string; is_active: boolean; last_login: string | null }): string {
  const who = whoLine(user);
  if (!user.is_active) return settingsServer("people.presentDeactivated", {who});
  const iso = user.last_login;
  const date = iso ? new Date(iso) : null, seconds = date ? secondsFromNow(date) : NaN;
  if (!date || !Number.isFinite(seconds)) return settingsServer("people.presentNever", {who});
  const unit = Math.abs(seconds) < 60 ? "second" : Math.abs(seconds) < 3600 ? "minute" : Math.abs(seconds) < 86400 ? "hour" : "day";
  const time = Math.abs(seconds) < 604800
    ? new Intl.RelativeTimeFormat(locale, {numeric: "auto"}).format(Math.round(seconds / {second:1,minute:60,hour:3600,day:86400}[unit]), unit)
    : new Intl.DateTimeFormat(locale, {dateStyle: "medium"}).format(date);
  return settingsServer("people.presentSeen", {who, time});
}
function dateTime(value: string | number | Date): string {
  return new Intl.DateTimeFormat(locale, {dateStyle: "medium", timeStyle: "short"}).format(new Date(value));
}


  const [users, setUsers] = useState<IdentityUser[]>([]);
  // When the list was read: a removed person whose date has passed by then can no longer be restored.
  const [listedAt, setListedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Create ("Add person")
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [newUsername, setNewUsername] = useState("");
  const [newFirstName, setNewFirstName] = useState("");
  const [newLastName, setNewLastName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRepeatPassword, setNewRepeatPassword] = useState("");
  const [newRole, setNewRole] = useState<"user" | "admin">("user");
  const [newActive, setNewActive] = useState(true);
  // A removed person's username or email, held while their data is kept: shown under its field.
  const [createHeld, setCreateHeld] = useState<{ field: "username" | "email"; message: string } | null>(null);

  // Manage
  const [manage, setManage] = useState<IdentityUser | null>(null);
  const [mFirstName, setMFirstName] = useState("");
  const [mLastName, setMLastName] = useState("");
  const [mEmail, setMEmail] = useState("");
  const [mAdmin, setMAdmin] = useState(false);
  const [mActive, setMActive] = useState(true);
  const [mPassword, setMPassword] = useState("");
  const [mRepeatPassword, setMRepeatPassword] = useState("");
  const [mBusy, setMBusy] = useState(false);
  const [mError, setMError] = useState("");
  const [mEmailHeld, setMEmailHeld] = useState("");
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [deleteHome, setDeleteHome] = useState(false);
  const [removeUntil, setRemoveUntil] = useState("");

  // Removed people: Restore, Remove now
  const [removedBusy, setRemovedBusy] = useState("");
  const [removedError, setRemovedError] = useState<{ id: string; message: string } | null>(null);
  const [removeNowArmed, setRemoveNowArmed] = useState("");
  const [notice, setNotice] = useState("");
  const present = users.filter((user) => !user.removedAt);
  const removed = users.filter((user) => user.removedAt);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await fetch("/api/apps/identity/users");
    if (res.ok) {
      const data = await res.json();
      setUsers(data.results || data.users || []);
      setListedAt(Date.now());
    } else {
      setError((await res.json().catch(() => ({}))).error || translateInterface("m6a8bcb8d2639"));
    }
    setLoading(false);
  }, [translateInterface]);

  useEffect(() => {
    load();
  }, [load]);

  // Who has Time Machine backups; null while that isn't known (the removal questions then say it for anyone).
  const [backedUp, setBackedUp] = useState<string[] | null>(null);
  useEffect(() => {
    fetch("/settings/api/drive", { cache: "no-store" }).then(async response => {
      const disks = response.ok ? (await response.json()).time_machine?.disks : null;
      if (Array.isArray(disks)) setBackedUp(disks.map(disk => disk.person));
    }).catch(() => undefined);
  }, []);
  const mayHaveBackups = (user: IdentityUser) => !backedUp || backedUp.includes(userId(user));

  async function mutationHeaders() {
	const response = await fetch("/settings/api/auth/csrf", { cache: "no-store" });
	const body = await response.json();
	if (!response.ok || !body.csrfToken) throw new Error(translateInterface("mfdd8ed13bfe2"));
	return { "Content-Type": "application/json", "X-CSRF-Token": body.csrfToken as string };
  }

  function resetCreateForm() {
    setNewUsername("");
    setNewFirstName("");
    setNewLastName("");
    setNewEmail("");
    setNewPassword("");
    setNewRepeatPassword("");
    setNewRole("user");
    setNewActive(true);
    setCreateError("");
    setCreateHeld(null);
  }

  /** The field and message of a 409 `name_held` answer (a removed person's username or email), else null. */
  function heldName(body: { code?: unknown; field?: unknown; name?: unknown }): { field: "username" | "email"; message: string } | null {
    if (body.code !== "name_held" || (body.field !== "username" && body.field !== "email")) return null;
    return {field: body.field, message: settingsServer("people.nameHeld", {name: String(body.name ?? "")})};
  }

  async function createUser() {
    const username = newUsername.trim();
    const firstName = newFirstName.trim();
    const lastName = newLastName.trim();
    const email = newEmail.trim();
    setCreateError("");
    setCreateHeld(null);
    if (!firstName || !username || !email || !newPassword || !newRepeatPassword) {
      setCreateError(translateInterface("mcc5ab5d937ad"));
      return;
    }
	if (newPassword !== newRepeatPassword) {
	  setCreateError(translateInterface("mb6eb82cd3300"));
	  return;
	}
	const passwordError = validateIdentityPassword(newPassword);
	if (passwordError) {
	  setCreateError(passwordError);
	  return;
	}
    setCreating(true);
    try {
	  const headers = await mutationHeaders();
      const res = await fetch("/api/apps/identity/users", {
		method: "POST",
		headers,
        body: JSON.stringify({ username, firstName, lastName, email, password: newPassword, repeatPassword: newRepeatPassword, is_active: newActive, isAdmin: newRole === "admin" }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const held = heldName(body);
        if (held) {
          setCreateHeld(held);
          return;
        }
        throw new Error(body.error || translateInterface("m384bef0cb927"));
      }
      setCreateOpen(false);
      resetCreateForm();
      await load();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : translateInterface("m384bef0cb927"));
    } finally {
      setCreating(false);
    }
  }

  function openManage(user: IdentityUser) {
    setManage(user);
    setMFirstName(user.firstName || user.name?.split(" ")[0] || "");
    setMLastName(user.lastName || "");
    setMEmail(user.email || "");
    setMAdmin(user.is_superuser);
    setMActive(user.is_active);
    setMPassword("");
    setMRepeatPassword("");
    setMError("");
    setMEmailHeld("");
    setDeleteArmed(false);
  }

  async function saveManage() {
    if (!manage) return;
    setMBusy(true);
    setMError("");
    setMEmailHeld("");
	if (mPassword) {
	  if (mPassword !== mRepeatPassword) {
		setMError(translateInterface("mb6eb82cd3300"));
		setMBusy(false);
		return;
	  }
	  const passwordError = validateIdentityPassword(mPassword);
	  if (passwordError) {
		setMError(passwordError);
		setMBusy(false);
		return;
	  }
	}
    try {
	  const headers = await mutationHeaders();
      const res = await fetch(`/api/apps/identity/users/${userId(manage)}`, {
		method: "PATCH",
		headers,
        body: JSON.stringify({ firstName: mFirstName.trim(), lastName: mLastName.trim(), email: mEmail.trim(), is_active: mActive, is_superuser: mAdmin }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const held = heldName(body);
        if (held?.field === "email") {
          setMEmailHeld(held.message);
          return;
        }
        throw new Error(body.error || translateInterface("m53ad6f999b1f"));
      }
      if (mPassword) {
        const pr = await fetch(`/api/apps/identity/users/${userId(manage)}/password`, {
          method: "POST",
		  headers,
          body: JSON.stringify({ password: mPassword, repeatPassword: mRepeatPassword }),
        });
        if (!pr.ok) throw new Error((await pr.json().catch(() => ({}))).error || translateInterface("m4ac76c52df40"));
      }
      setManage(null);
      await load();
    } catch (err) {
      setMError(err instanceof Error ? err.message : translateInterface("m53ad6f999b1f"));
    } finally {
      setMBusy(false);
    }
  }

  async function removeManaged() {
    if (!manage) return;
    setMBusy(true);
    setMError("");
    try {
	  const headers = await mutationHeaders();
	  // Always keeping what apps hold for them: Restore hands it back, and without it nearly every removal is refused.
	  // Their Home in Drive is kept until an admin deletes it, unless the admin ticks it to go with the removal.
	  const res = await fetch(`/api/people/${userId(manage)}?retainData=true${deleteHome ? "&deleteHome=true" : ""}`, { method: "DELETE", headers });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || translateInterface("m7a91db72b733"));
      setManage(null);
      setNotice("");
      await load();
    } catch (err) {
      setMError(err instanceof Error ? err.message : translateInterface("m7a91db72b733"));
    } finally {
      setMBusy(false);
    }
  }

  function armRemove() {
    setRemoveUntil(dateTime(Date.now() + REMOVAL_GRACE_MS));
    setDeleteHome(false);
    setDeleteArmed(true);
  }

  async function restoreRemoved(user: IdentityUser) {
    const id = userId(user), name = user.name || user.username;
    setRemovedBusy(id);
    setRemovedError(null);
    setNotice("");
    try {
      const headers = await mutationHeaders();
      const res = await fetch(`/api/people/${id}/restore`, { method: "POST", headers });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || settingsServer("people.restoreFailed"));
      const lost: string[] = Array.isArray(body.lostApps) ? body.lostApps : [];
      setNotice(lost.length
        ? settingsServer("people.restoredLost", {name, apps: new Intl.ListFormat(locale, {type: "conjunction"}).format(lost)})
        : settingsServer("people.restored", {name}));
      await load();
    } catch (err) {
      setRemovedError({id, message: err instanceof Error ? err.message : settingsServer("people.restoreFailed")});
    } finally {
      setRemovedBusy("");
    }
  }

  async function removeNow(user: IdentityUser) {
    const id = userId(user);
    setRemovedBusy(id);
    setRemovedError(null);
    setNotice("");
    try {
      const headers = await mutationHeaders();
      const res = await fetch(`/api/people/${id}?now=true`, { method: "DELETE", headers });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || settingsServer("people.removeNowFailed"));
      setRemoveNowArmed("");
      await load();
    } catch (err) {
      setRemovedError({id, message: err instanceof Error ? err.message : settingsServer("people.removeNowFailed")});
    } finally {
      setRemovedBusy("");
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title={translateInterface("m7db20897053b")} description={translateInterface("m802f5286af98")} />

      {/* People list */}
      <section aria-labelledby="people-list-heading">
        <div className="mb-3 flex min-w-0 items-center justify-between gap-3">
          <h2 id="people-list-heading" className="min-w-0 text-[15px] font-semibold tabular-nums">{loading ? translateInterface("m7db20897053b") : translateInterface("peopleCount", {count: present.length})}</h2>
          <Button className="shrink-0" onClick={() => setCreateOpen(true)}>
            <Plus className="size-4" />{translateInterface("m66848b5361f4")}</Button>
        </div>

        {loading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : error ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-[.875rem] border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            <span className="min-w-0">{error}</span>
            <Button variant="outline" size="sm" onClick={load}>{settingsServer("people.tryAgain")}</Button>
          </div>
        ) : present.length === 0 ? (
          <div className="rounded-[.875rem] border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">{translateInterface("md7647966904f")}</div>
        ) : (
          <ul className="settings-group">
            {present.map((user) => (
              <li key={userId(user) || user.username} className="flex min-h-[3.75rem] min-w-0 items-center gap-3.5 px-4 py-2.5">
                <span
                  aria-hidden="true"
                  className={`flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[13px] font-semibold text-primary ${user.is_active ? "" : "opacity-60"}`}
                >
                  {initialsOf(user)}
                </span>
                <div className={`min-w-0 flex-1 ${user.is_active ? "" : "opacity-60"}`}>
                  <p className="flex min-w-0 items-center gap-2 text-[15px] font-medium">
                    <span className="truncate">{user.name || user.username}</span>
                    {user.is_superuser && (
                      <span className="inline-flex shrink-0 items-center rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                        {translateInterface("mc1c224b03cd9")}</span>
                    )}
                  </p>
                  <p className="truncate text-[13px] text-muted-foreground">{presentLine(user)}</p>
                </div>
                <Button variant="ghost" size="sm" className="shrink-0" onClick={() => openManage(user)} aria-label={settingsServer("people.manageNamed", {name: user.name || user.username})}>
                  {translateInterface("m5a23444828db")}</Button>
              </li>
            ))}
          </ul>
        )}
        {notice && <p role="status" className="mt-3 text-sm text-muted-foreground">{notice}</p>}
      </section>

      {/* Removed people, restorable until their removal is final */}
      {!loading && !error && removed.length > 0 && (
        <section aria-labelledby="people-removed-heading">
          <h2 id="people-removed-heading" className="mb-3 text-[15px] font-semibold">{settingsServer("people.removedHeading")}</h2>
          <ul className="settings-group">
            {removed.map((user) => {
              const id = userId(user), name = user.name || user.username, busy = removedBusy === id;
              // Past the date the final step only waits (the minute pass, or a refusal shown below): Restore is over.
              const restorable = Boolean(user.restorableUntil) && Date.parse(user.restorableUntil!) > listedAt;
              const armed = removeNowArmed === id;
              return (
                <li key={id || user.username} className="min-w-0 space-y-2 px-4 py-2.5">
                  <div className="flex min-h-[2.75rem] min-w-0 flex-wrap items-center gap-x-3.5 gap-y-2">
                    <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-[13px] font-semibold text-muted-foreground">
                      {initialsOf(user)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[15px] font-medium">{name}</p>
                      <p className="truncate text-[13px] text-muted-foreground">
                        {restorable
                          ? settingsServer("people.removedUntil", {who: user.username, date: dateTime(user.restorableUntil!)})
                          : settingsServer("people.removedDue", {who: user.username})}
                      </p>
                    </div>
                    {/* Remove now asks in the row itself: the question replaces the row's actions. */}
                    <div className="flex shrink-0 gap-2">
                      {armed ? (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => setRemoveNowArmed("")} disabled={busy}>
                            {translateInterface("m19766ed6ccb2")}</Button>
                          <Button variant="destructive" size="sm" onClick={() => removeNow(user)} disabled={busy}>
                            {busy && <Loader2 className="size-4 animate-spin" />}
                            {settingsServer("people.removeNow")}</Button>
                        </>
                      ) : (
                        <>
                          <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => { setRemoveNowArmed(id); setRemovedError(null); }} disabled={Boolean(removedBusy)}>
                            {settingsServer("people.removeNow")}</Button>
                          {restorable && (
                            <Button variant="outline" size="sm" onClick={() => restoreRemoved(user)} disabled={Boolean(removedBusy)} aria-label={settingsServer("people.restoreNamed", {name})}>
                              {busy && <Loader2 className="size-4 animate-spin" />}
                              {settingsServer("people.restore")}</Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  {armed && mayHaveBackups(user) && <p className="text-sm">{settingsServer("people.removeBackup")}</p>}
                  {armed && <p className="text-sm">{settingsServer("people.removeNowConfirm", {name})}</p>}
                  {user.removalError && (
                    <p className="text-[13px] text-destructive">{settingsServer("people.removalWaiting", {reason: user.removalError})}</p>
                  )}
                  {removedError?.id === id && <p role="alert" className="text-sm text-destructive">{removedError.message}</p>}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Add person modal */}
      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg space-y-4 rounded-xl border bg-background p-5 shadow-lg">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold">{translateInterface("m66848b5361f4")}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{translateInterface("m4cd374a24e2c")}</p>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={() => { setCreateOpen(false); resetCreateForm(); }} aria-label={translateInterface("m7d9eb7acb13e")}>
                <X className="size-4" />
              </Button>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="new-first-name">{translateInterface("m702ef921ed1d")}</Label>
                <Input id="new-first-name" value={newFirstName} onChange={(e) => setNewFirstName(e.target.value)} disabled={creating} autoComplete="given-name" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-last-name">{translateInterface("m7b4888049459")}{" "}<span className="text-muted-foreground">{translateInterface("m0059798b7f70")}</span></Label>
                <Input id="new-last-name" value={newLastName} onChange={(e) => setNewLastName(e.target.value)} disabled={creating} autoComplete="family-name" />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="new-username">{translateInterface("me3b89e9d33f8")}</Label>
                <Input id="new-username" value={newUsername} onChange={(e) => { setNewUsername(e.target.value); setCreateHeld(null); }} disabled={creating} autoComplete="username" aria-invalid={createHeld?.field === "username"} aria-describedby={createHeld?.field === "username" ? "new-username-held" : undefined} />
                {createHeld?.field === "username" && <p id="new-username-held" role="alert" className="text-[13px] text-destructive">{createHeld.message}</p>}
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="new-email">{translateInterface("m969ccbd3cf63")}</Label>
                <Input id="new-email" type="email" value={newEmail} onChange={(e) => { setNewEmail(e.target.value); setCreateHeld(null); }} disabled={creating} aria-invalid={createHeld?.field === "email"} aria-describedby={createHeld?.field === "email" ? "new-email-held" : undefined} />
                {createHeld?.field === "email" && <p id="new-email-held" role="alert" className="text-[13px] text-destructive">{createHeld.message}</p>}
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-password">{translateInterface("me7cf3ef4f17c")}</Label>
				<Input id="new-password" type="password" minLength={IDENTITY_PASSWORD_MIN_LENGTH} maxLength={IDENTITY_PASSWORD_MAX_LENGTH} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} disabled={creating} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="new-repeat-password">{translateInterface("mb74070f90e8c")}</Label>
                <Input id="new-repeat-password" type="password" minLength={IDENTITY_PASSWORD_MIN_LENGTH} maxLength={IDENTITY_PASSWORD_MAX_LENGTH} value={newRepeatPassword} onChange={(e) => setNewRepeatPassword(e.target.value)} disabled={creating} />
              </div>
            </div>
            <div className="space-y-2">
              <Label>{translateInterface("m14736a2eb9f4")}</Label>
              <div className="grid grid-cols-2 gap-2">
                {(["user", "admin"] as const).map((role) => (
                  <button
                    key={role}
                    type="button"
                    onClick={() => setNewRole(role)}
                    disabled={creating}
                    className={`flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
                      newRole === role ? "border-primary bg-primary/10 text-primary" : "hover:bg-muted"
                    }`}
                  >
                    {role === "admin" && <ShieldCheck className="size-4" />}
                    {role === "admin" ? translateInterface("mc1c224b03cd9") : translateInterface("mb512d97e7cbf")}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 text-sm"><Label htmlFor="new-active">{translateInterface("m92340695899b")}</Label><Switch id="new-active" checked={newActive} onCheckedChange={setNewActive} disabled={creating} /></div>
            {createError && <p className="text-sm text-destructive">{createError}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => { setCreateOpen(false); resetCreateForm(); }} disabled={creating}>
                {translateInterface("m19766ed6ccb2")}</Button>
              <Button onClick={createUser} disabled={creating}>
                {creating ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
                {translateInterface("m66848b5361f4")}</Button>
            </div>
          </div>
        </div>
      )}

      {/* Manage modal */}
      {manage && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg space-y-4 rounded-xl border bg-background p-5 shadow-lg">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold">{translateInterface("m5a23444828db")}{" "}{manage.name || manage.username}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{manage.username}</p>
              </div>
              <Button variant="ghost" size="icon-sm" onClick={() => setManage(null)} aria-label={translateInterface("m7d9eb7acb13e")}>
                <X className="size-4" />
              </Button>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="m-first-name">{translateInterface("m702ef921ed1d")}</Label>
                <Input id="m-first-name" value={mFirstName} onChange={(e) => setMFirstName(e.target.value)} disabled={mBusy} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="m-last-name">{translateInterface("m7b4888049459")}{" "}<span className="text-muted-foreground">{translateInterface("m0059798b7f70")}</span></Label>
                <Input id="m-last-name" value={mLastName} onChange={(e) => setMLastName(e.target.value)} disabled={mBusy} />
              </div>
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor="m-email">{translateInterface("m969ccbd3cf63")}</Label>
                <Input id="m-email" type="email" value={mEmail} onChange={(e) => { setMEmail(e.target.value); setMEmailHeld(""); }} disabled={mBusy} aria-invalid={Boolean(mEmailHeld)} aria-describedby={mEmailHeld ? "m-email-held" : undefined} />
                {mEmailHeld && <p id="m-email-held" role="alert" className="text-[13px] text-destructive">{mEmailHeld}</p>}
              </div>
            </div>
            <div className="space-y-2">
              <Label>{translateInterface("m14736a2eb9f4")}</Label>
              <div className="grid grid-cols-2 gap-2">
                {([false, true] as const).map((admin) => (
                  <button
                    key={String(admin)}
                    type="button"
                    onClick={() => setMAdmin(admin)}
                    disabled={mBusy}
                    className={`flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
                      mAdmin === admin ? "border-primary bg-primary/10 text-primary" : "hover:bg-muted"
                    }`}
                  >
                    {admin && <ShieldCheck className="size-4" />}
                    {admin ? translateInterface("mc1c224b03cd9") : translateInterface("mb512d97e7cbf")}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 text-sm"><Label htmlFor="manage-active">{translateInterface("m856d470da6f0")}</Label><Switch id="manage-active" checked={mActive} onCheckedChange={setMActive} disabled={mBusy} /></div>
            <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="m-password">{translateInterface("me0edfeb3a71a")}</Label>
              <Input
                id="m-password"
                type="password"
				value={mPassword}
				minLength={IDENTITY_PASSWORD_MIN_LENGTH}
				maxLength={IDENTITY_PASSWORD_MAX_LENGTH}
                onChange={(e) => setMPassword(e.target.value)}
                disabled={mBusy}
                placeholder={translateInterface("m25a1ae17f01b")}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="m-repeat-password">{translateInterface("mb74070f90e8c")}</Label>
              <Input id="m-repeat-password" type="password" value={mRepeatPassword} minLength={IDENTITY_PASSWORD_MIN_LENGTH} maxLength={IDENTITY_PASSWORD_MAX_LENGTH} onChange={(e) => setMRepeatPassword(e.target.value)} disabled={mBusy} placeholder={translateInterface("m25a1ae17f01b")} />
            </div>
            </div>
            {deleteArmed && (
              <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3">
                <p className="text-sm font-medium">{translateInterface("maf102679b073")}</p>
                {mayHaveBackups(manage) && <p className="text-sm">{settingsServer("people.removeBackup")}</p>}
                <p className="text-sm">{settingsServer("people.removeConfirm", {name: manage.name || manage.username, date: removeUntil})}</p>
                <div className="flex items-start gap-3">
                  <Switch id="m-delete-home" checked={deleteHome} onCheckedChange={setDeleteHome} disabled={mBusy} />
                  <Label htmlFor="m-delete-home" className="text-sm font-normal leading-snug">
                    {settingsServer("people.removeDeleteHome")}</Label>
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setDeleteArmed(false)} disabled={mBusy}>
                    {translateInterface("m19766ed6ccb2")}</Button>
                  <Button variant="destructive" size="sm" onClick={removeManaged} disabled={mBusy}>
                    {mBusy && <Loader2 className="size-4 animate-spin" />}
                    {settingsServer("people.remove")}</Button>
                </div>
              </div>
            )}
            {mError && <p role="alert" className="text-sm text-destructive">{mError}</p>}
            <div className="flex items-center justify-between gap-2 border-t pt-4">
              {deleteArmed ? <span /> : (
                <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={armRemove} disabled={mBusy}>
                  {translateInterface("md2f352eb9691")}</Button>
              )}
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setManage(null)} disabled={mBusy}>
                  {translateInterface("m19766ed6ccb2")}</Button>
                <Button onClick={saveManage} disabled={mBusy}>
                  {mBusy && <Loader2 className="size-4 animate-spin" />}
                  {translateInterface("mdd0ae7a5cbcf")}</Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
