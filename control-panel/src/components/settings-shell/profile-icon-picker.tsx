"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import Image from "next/image";
import { ImagePlus, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { Sheet } from "@youeye/branding/sheet";
import type { PictureChoice } from "@/lib/picture-choices";
import { PHOTO_TYPES } from "@/lib/picture-choices";
import { PROFILE_ICON_CATEGORIES, PROFILE_ICON_PRESETS, getProfileIconPreset, type ProfileIconPreset } from "@/lib/profile-icon-presets";
import type { PicturePick } from "./use-picture-choice";

function Drawn({ preset }: { preset: ProfileIconPreset }) {
  return (
    <span className="picture-face" style={{ background: `linear-gradient(135deg, ${preset.background[0]}, ${preset.background[1]})` }}>
      <Image src={preset.artwork} alt="" width={156} height={156} unoptimized loading="lazy" draggable={false} />
    </span>
  );
}

function Face({ choice, name }: { choice: PictureChoice | null; name: string }) {
  const preset = choice?.kind === "preset" ? getProfileIconPreset(choice.id) : undefined;
  if (preset) return <Drawn preset={preset} />;
  return (
    // The first letter shows where there is no picture, and behind one that doesn't load.
    <span className="picture-face picture-letter">
      <span aria-hidden="true">{[...name][0]?.toUpperCase()}</span>
      {choice && choice.kind !== "preset" && (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={choice.url} src={choice.url} alt="" className="picture-photo" draggable={false} onError={(event) => { event.currentTarget.hidden = true; }} />
      )}
    </span>
  );
}

/**
 * A person's picture: the picked one large with their name, and twelve side by side to pick from, theirs first. The page
 * around it holds the choice (`usePictureChoice`) and saves it.
 */
export function ProfileIconPicker({ picture, name, disabled = false }: { picture: PicturePick; name: string; disabled?: boolean }) {
  const t = useTranslations("profilePicture");
  const [all, setAll] = useState(false);
  const [said, setSaid] = useState({ text: "", times: 0 });
  const group = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const { choices, picked } = picture;
  const off = disabled || picture.saving;
  if (!choices) return null;

  const label = (choice: PictureChoice) => (choice.kind === "preset" ? t(`names.${choice.id}`) : t(choice.kind));
  const say = (text: string) => setSaid(({ times }) => ({ text, times: times + 1 }));

  function move(event: KeyboardEvent, from: number) {
    const columns = getComputedStyle(group.current!).gridTemplateColumns.split(" ").length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    if (!step) return;
    event.preventDefault();
    const at = (from + step + choices!.list.length) % choices!.list.length;
    picture.pick(at);
    group.current!.querySelectorAll<HTMLElement>('[role="radio"]')[at]?.focus();
  }

  return (
    <div className="picture-pick">
      <div className="picture-main">
        <div className="picture-now"><Face choice={picked} name={name} /><span>{name}</span></div>
        <div className="picture-faces" role="radiogroup" aria-label={t("choices")} ref={group}>
          {choices.list.map((choice, i) => (
            <button
              key={choice.kind === "preset" ? choice.id : choice.kind}
              type="button"
              role="radio"
              aria-checked={i === choices.at}
              aria-label={label(choice)}
              tabIndex={i === Math.max(choices.at, 0) ? 0 : -1}
              disabled={off}
              onClick={() => picture.pick(i)}
              onKeyDown={(event) => move(event, i)}
            >
              <Face choice={choice} name={name} />
            </button>
          ))}
        </div>
      </div>
      <div className="picture-under">
        <button type="button" disabled={off} onClick={() => { picture.others(); say(t("othersCame", { count: choices.list.length - (picked ? 1 : 0) })); }}>
          <RefreshCw size={18} aria-hidden="true" />{t("others")}
        </button>
        <button type="button" disabled={off} aria-haspopup="dialog" onClick={() => setAll(true)}>{t("seeAll")}</button>
        <button type="button" disabled={off} onClick={() => file.current?.click()}><ImagePlus size={18} aria-hidden="true" />{t("upload")}</button>
        <input
          ref={file}
          type="file"
          accept={PHOTO_TYPES.join(",")}
          hidden
          onChange={(event) => {
            const chosen = event.target.files?.[0];
            event.target.value = "";
            if (chosen) void picture.upload(chosen).then((ok) => { if (ok) say(t("picked", { name: t("photo") })); });
          }}
        />
      </div>
      {/* The words end differently each time, or the same ones would not be said again. */}
      <p role="status" className="sr-only">{said.text && `${said.text}${said.times % 2 ? "" : "\u00a0"}`}</p>
      {picture.unreadable && !picked && <p className="picture-note">{t("unreadable")}</p>}
      {picture.error && <p role="alert" className="picture-note" data-tone="danger">{t(picture.error)}</p>}
      {all && (
        <Sheet title={t("all")} closeLabel={t("close")} tall onClose={() => setAll(false)}>
          {PROFILE_ICON_CATEGORIES.map((category) => (
            <section key={category} className="picture-category" aria-label={t(`categories.${category}`)}>
              <h3>{t(`categories.${category}`)}</h3>
              <div className="picture-faces">
                {PROFILE_ICON_PRESETS.filter((preset) => preset.category === category).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={picked?.kind === "preset" && picked.id === preset.id}
                    aria-label={t(`names.${preset.id}`)}
                    onClick={() => {
                      picture.use({ kind: "preset", id: preset.id });
                      say(t("picked", { name: t(`names.${preset.id}`) }));
                      setAll(false);
                    }}
                  >
                    <Drawn preset={preset} />
                  </button>
                ))}
              </div>
            </section>
          ))}
        </Sheet>
      )}
    </div>
  );
}
