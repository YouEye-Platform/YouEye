import { PROFILE_ICON_CATEGORIES, PROFILE_ICON_PRESETS } from "./profile-icon-presets";

/** A picture a person can pick: the one they have, a photo from their device, or one of the drawn ones. */
export type PictureChoice =
  | { kind: "current"; url: string }
  | { kind: "photo"; url: string; file: File }
  | { kind: "preset"; id: string };

/** The pictures side by side. `at` is the picked one, or -1 when none is. */
export interface PictureChoices { list: PictureChoice[]; at: number }

export const PICTURE_CHOICES = 12;
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

export const samePicture = (a: PictureChoice | null | undefined, b: PictureChoice | null | undefined) =>
  a === b || (a?.kind === "preset" && b?.kind === "preset" && a.id === b.id);

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const list = [...items];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/** `count` drawn pictures from all categories in turn, none of `without`, in a mixed order. */
function drawn(count: number, without: readonly PictureChoice[], random: () => number): PictureChoice[] {
  const taken = new Set(without.flatMap((choice) => (choice.kind === "preset" ? [choice.id] : [])));
  const decks = shuffled(PROFILE_ICON_CATEGORIES, random).map((category) =>
    shuffled(PROFILE_ICON_PRESETS.filter((preset) => preset.category === category && !taken.has(preset.id)), random));
  const picked: PictureChoice[] = [];
  for (let i = 0; picked.length < count; i++) {
    const preset = decks[i % decks.length].pop();
    if (preset) picked.push({ kind: "preset", id: preset.id });
  }
  return shuffled(picked, random);
}

/** The first twelve: the picture the person has, picked, then drawn ones. Without one, `start` picks one for them. */
export function firstPictures(current: string | null, start: boolean, random = Math.random): PictureChoices {
  const own: PictureChoice[] = current ? [{ kind: "current", url: current }] : [];
  return { list: [...own, ...drawn(PICTURE_CHOICES - own.length, [], random)], at: own.length || start ? 0 : -1 };
}

/** The person's own pictures stay in reach whatever else comes: they are nowhere else to be found again. */
const own = (list: readonly PictureChoice[]): PictureChoice[] => list.filter((choice) => choice.kind !== "preset");

/** New ones to pick from, none of those shown now; the picked one stays, first. */
export function otherPictures({ list, at }: PictureChoices, random = Math.random): PictureChoices {
  const picked: PictureChoice[] = list.slice(Math.max(at, 0), at + 1);
  const kept = [...picked, ...own(list).filter((choice) => choice !== picked[0])];
  return { list: [...kept, ...drawn(PICTURE_CHOICES - kept.length, list, random)], at: picked.length - 1 };
}

/** One from somewhere else, put first and picked. A new photo takes the place of the one before it. */
export function withPicture({ list }: PictureChoices, choice: PictureChoice): PictureChoices {
  const rest = list.filter((other) => !samePicture(other, choice) && !(choice.kind === "photo" && other.kind === "photo"));
  const kept = own(rest);
  return { list: [choice, ...kept, ...rest.filter((other) => !kept.includes(other))].slice(0, PICTURE_CHOICES), at: 0 };
}
