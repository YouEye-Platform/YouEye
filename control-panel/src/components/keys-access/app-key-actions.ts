/**
 * The make action an App keys row offers (Settings → Keys and access), from what the row says (`AppKeyRow` in
 * lib/vault/rows.ts). Pure, so the page and its spec read the same rule.
 */

/** What `makeAction` reads of a row. */
export interface MakeActionRow {
  makes: boolean;
  removes: boolean;
  state: "made" | "added" | "needs_key" | "not_yet";
  refused?: boolean;
}

/**
 * The make button of a row, or null when YouEye cannot make the app's keys. `label` is its message in `appKeys`;
 * `confirm`, when set, is the confirmation's text: a key YouEye made is made again only once the person confirms.
 *
 * - A key YouEye made: "Make a new one". In an app whose api-user file has `remove:` steps, the old key goes from the
 *   app first (`makeNewBody`). In one without (Paperless-ngx hands out the person's one token), running the file again
 *   keeps the key the app has for the person now (`makeAgainBody`): the way back when the app refuses the kept one,
 *   for example after the person made a new token in the app.
 * - A refused key: made again at once (nothing working is replaced).
 * - No key yet, or one the person added: "Make key".
 */
export function makeAction(row: MakeActionRow): { label: "make" | "makeNew"; confirm?: "makeNewBody" | "makeAgainBody" } | null {
  if (!row.makes) return null;
  if (row.refused) return { label: row.removes ? "makeNew" : "make" };
  if (row.state === "made") return { label: "makeNew", confirm: row.removes ? "makeNewBody" : "makeAgainBody" };
  if (row.state === "not_yet" || row.state === "added") return { label: "make" };
  return null;
}
