/**
 * Drive's pages as the dashboard knows them: the Control Panel's Drive keeper tells the dashboard after each pass
 * whether Drive's pages are set up (their address, or none), who may use them (the YouEye ID subjects of the people
 * with a Home), and the SHA-256 of the key Drive's own server uses to ask for a person's header
 * (`PUT /api/ui-bridge/drive`). Kept in `system_settings` under `drive_pages`; a dashboard that has never heard from
 * the keeper holds nothing, which counts as "no Drive".
 *
 * Drive's server is not an app: it has no app credential and no permissions. With its key it may read, for a person
 * on the list, only what a native app's header shows (`GET /api/v1/header/config` with no app list, and the unread
 * count of `GET /api/v1/notifications`).
 */

import { createHash, timingSafeEqual } from "node:crypto";

/** The `X-YouEye-App` Drive's server sends. */
export const DRIVE_APP = "drive";

export interface DrivePages {
  /** `https://drive.<domain>` */
  origin: string;
  /** YouEye ID subjects of the people who may use Drive now. */
  subjects: string[];
  /** SHA-256 (hex) of Drive's header key. */
  keySha256: string;
}

const SUBJECT = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_SUBJECTS = 10_000;

/** An `https://drive.<domain>` origin, or null. */
function driveOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 260) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    if (!url.hostname.startsWith("drive.") || url.hostname.split(".").length < 3) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * What the keeper's push says: Drive's pages (set up), null (no Drive: no domain, an app holds `drive.<domain>`, the
 * pages turned off), or an error for a body the dashboard can't take.
 */
export function parseDrivePagesPush(body: unknown): { ok: true; pages: DrivePages | null } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "a JSON object is required" };
  const value = body as { origin?: unknown; subjects?: unknown; key_sha256?: unknown };
  if (value.origin === null) return { ok: true, pages: null };
  const origin = driveOrigin(value.origin);
  if (!origin) return { ok: false, error: "origin must be https://drive.<domain> or null" };
  if (typeof value.key_sha256 !== "string" || !SHA256.test(value.key_sha256)) {
    return { ok: false, error: "key_sha256 must be a SHA-256 in hex" };
  }
  if (!Array.isArray(value.subjects) || value.subjects.length > MAX_SUBJECTS
    || !value.subjects.every(subject => typeof subject === "string" && SUBJECT.test(subject))) {
    return { ok: false, error: "subjects must be a list of YouEye ID subjects" };
  }
  return { ok: true, pages: { origin, subjects: [...new Set(value.subjects as string[])].sort(), keySha256: value.key_sha256 } };
}

/** The stored value, as the dashboard reads it: anything but a whole, valid record is "no Drive". */
export function drivePagesFromStored(stored: unknown): DrivePages | null {
  if (!stored || typeof stored !== "object") return null;
  const value = stored as { origin?: unknown; subjects?: unknown; keySha256?: unknown };
  const parsed = parseDrivePagesPush({ origin: value.origin ?? null, subjects: value.subjects, key_sha256: value.keySha256 });
  return parsed.ok ? parsed.pages : null;
}

/** Whether a person (their YouEye ID subject) may use Drive's pages now. */
export function mayUseDrivePages(pages: DrivePages | null, subject: string | null | undefined): boolean {
  return !!pages && !!subject && pages.subjects.includes(subject);
}

/** Drive's address for a person, or null when Drive is not set up or not theirs. */
export function driveUrlFor(pages: DrivePages | null, subject: string | null | undefined): string | null {
  return mayUseDrivePages(pages, subject) ? pages!.origin : null;
}

function bearer(headers: Headers): string | null {
  const match = /^Bearer ([A-Za-z0-9._~-]{16,512})$/.exec(headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/** A call that says it is Drive's server (`X-YouEye-App: drive`): it is answered as Drive's, or refused. */
export function claimsDrive(headers: Headers): boolean {
  return headers.get("x-youeye-app") === DRIVE_APP;
}

/**
 * The person a call from Drive's server is for: its key matches the one the keeper told (compared in constant time),
 * and `X-YouEye-User` is a subject on the Drive list. Null for anything else: no Drive, a wrong or missing key, a
 * person off the list, the bridge token or another app's headers on the same call.
 */
export function driveCaller(headers: Headers, pages: DrivePages | null): { subject: string } | null {
  if (!pages || !claimsDrive(headers) || headers.has("x-ui-bridge-token") || headers.has("x-app-slug")) return null;
  const key = bearer(headers);
  if (!key) return null;
  const given = createHash("sha256").update(key, "utf8").digest();
  const expected = Buffer.from(pages.keySha256, "hex");
  if (expected.length !== given.length || !timingSafeEqual(given, expected)) return null;
  const subject = headers.get("x-youeye-user") ?? "";
  return mayUseDrivePages(pages, subject) ? { subject } : null;
}
