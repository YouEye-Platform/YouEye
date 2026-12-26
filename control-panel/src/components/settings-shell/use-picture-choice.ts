"use client";

import { useRef, useState } from "react";
import {
  PHOTO_MAX_BYTES, PHOTO_TYPES, firstPictures, otherPictures, samePicture, withPicture, type PictureChoice, type PictureChoices,
} from "@/lib/picture-choices";
import { uiSettingsApi } from "./api-base";

export type PictureError = "saveFailed" | "noAnswer" | "wrongType" | "tooBig";
/** What the person has now: a picture, none (`url` null), or not known because it couldn't be read. */
export type CurrentPicture = { known: true; url: string | null } | { known: false };

/** The account's picture, else the dashboard profile's. An answer that is missing leaves it unknown, unless the other has one. */
export function currentPicture(account: { avatarUrl?: string | null } | null, local: { image?: string | null } | null): CurrentPicture {
  const url = account?.avatarUrl || local?.image || null;
  return url || (account && local) ? { known: true, url } : { known: false };
}

export async function readCurrentPicture(): Promise<CurrentPicture> {
  const read = async (path: string) => {
    try {
      const res = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  };
  const [account, local] = await Promise.all([read("/api/user/profile"), read(uiSettingsApi("profile"))]);
  return currentPicture(account, local);
}

const readPhoto = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/** The picture being picked. Nothing is sent until `save`, and then only when it differs from what the person has. */
export function usePictureChoice() {
  const [choices, setChoices] = useState<PictureChoices | null>(null);
  const [saved, setSaved] = useState<PictureChoice | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<PictureError | null>(null);
  const sending = useRef(false);
  const picked = choices?.list[choices.at] ?? null;

  /** `start`: someone without a picture begins with one picked for them. */
  function begin(current: CurrentPicture, { start }: { start: boolean }) {
    const first = firstPictures(current.known ? current.url : null, start && current.known);
    setChoices(first);
    setSaved(first.list[0].kind === "current" ? first.list[0] : null);
    setUnreadable(!current.known);
    setError(null);
  }
  function change(next: (held: PictureChoices) => PictureChoices) {
    if (sending.current) return;
    setError(null);
    setChoices((held) => held && next(held));
  }
  /** Whether the photo can be used; it waits for `save` like any other. */
  async function upload(file: File): Promise<boolean> {
    if (!PHOTO_TYPES.includes(file.type)) { setError("wrongType"); return false; }
    if (file.size > PHOTO_MAX_BYTES) { setError("tooBig"); return false; }
    try {
      const url = await readPhoto(file);
      change((held) => withPicture(held, { kind: "photo", url, file }));
      return true;
    } catch { setError("wrongType"); return false; }
  }
  /** Sends the picked picture once. `url` is its new address, null when nothing had to be sent. */
  async function save(): Promise<{ ok: true; url: string | null } | { ok: false }> {
    if (sending.current) return { ok: false };
    if (!picked || picked.kind === "current" || samePicture(picked, saved)) return { ok: true, url: null };
    sending.current = true; setSaving(true); setError(null);
    try {
      let init: RequestInit;
      if (picked.kind === "photo") {
        const body = new FormData(); body.append("file", picked.file);
        init = { method: "POST", body };
      } else init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ presetId: picked.id }) };
      const res = await fetch("/api/user/avatar", init).catch(() => null);
      if (!res?.ok) { setError(res ? "saveFailed" : "noAnswer"); return { ok: false }; }
      const { url } = await res.json().catch(() => ({ url: null }));
      setSaved(picked); setUnreadable(false);
      // The picture from before is gone from the server, so it can't be picked again.
      setChoices((held) => {
        if (!held) return held;
        const list = held.list.filter((choice) => choice.kind !== "current");
        return { list, at: list.indexOf(picked) };
      });
      return { ok: true, url: url || (picked.kind === "photo" ? picked.url : null) };
    } finally { sending.current = false; setSaving(false); }
  }
  return {
    choices, picked, unreadable, saving, error, begin, upload, save,
    pick: (at: number) => change((held) => ({ ...held, at })),
    others: () => change((held) => otherPictures(held)),
    use: (choice: PictureChoice) => change((held) => withPicture(held, choice)),
  };
}
export type PicturePick = ReturnType<typeof usePictureChoice>;
