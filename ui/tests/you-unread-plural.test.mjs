// The YouEye button's label counts unread notifications: every language has the plural forms it needs
// ("1 unread notification", never "1 unread notifications"), in the dashboard's and the Control Panel's catalogues.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "../..");
const forms = { en: ["one", "other"], de: ["one", "other"], es: ["one", "other"], fr: ["one", "other"], ru: ["one", "few", "many", "other"] };

for (const component of ["ui", "control-panel"]) {
  for (const [lang, needed] of Object.entries(forms)) {
    test(`${component} ${lang}: the unread count in the YouEye button's label is a plural`, () => {
      const message = JSON.parse(readFileSync(join(root, component, "messages", `${lang}.json`), "utf8")).shell.youWithUnread;
      assert.match(message, /\{count, plural, /);
      for (const form of needed) assert.match(message, new RegExp(`\\b${form} \\{# `), `${lang} lacks the ${form} form`);
    });
  }
}
