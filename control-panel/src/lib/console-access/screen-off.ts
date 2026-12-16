/**
 * After how many minutes without a key press the box's own screen turns off: the choices Spine takes
 * (`PUT /api/console/settings` `screen_off_after_minutes`). 0 = never; 10 is Spine's default.
 */
export const SCREEN_OFF_MINUTES = [0, 1, 5, 10, 30, 60] as const;

export type ScreenOffMinutes = (typeof SCREEN_OFF_MINUTES)[number];

/** Exactly one of the choices: a number, never a string such as "10". */
export function isScreenOffMinutes(value: unknown): value is ScreenOffMinutes {
  return typeof value === 'number' && (SCREEN_OFF_MINUTES as readonly number[]).includes(value);
}
