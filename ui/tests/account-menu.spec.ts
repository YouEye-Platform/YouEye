import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { accountItems } from '../../packages/account/items';
import assert from 'node:assert/strict';

// The menu's own rules (no "Manage your account", the 76 px picture, the responsive width, Light/Dark/Auto)
// are tested where it lives: node --test packages/account/tests/*.spec.mjs. Here: the dashboard shows it.
const uiRoot = process.env.UI_ROOT || join(import.meta.dirname, '..');
function read(path: string): string {
  return readFileSync(join(uiRoot, path), 'utf8');
}

test('the top right menu is the shared account panel in a popover (Tab reaches every row)', () => {
  const src = read('src/components/layout/user-menu.tsx');
  assert.match(src, /from "@youeye\/account"/);
  assert.match(src, /<PopoverPrimitive\.Trigger asChild>\s*<AccountTrigger /);
  assert.match(src, /<AccountPanel/);
  assert.match(src, /items=\{accountItems\(\)\}/);
  assert.match(src, /sideOffset=\{ACCOUNT_PANEL_OFFSET\}/);
  // The shared panel's box, scrolling inside itself on a short window.
  assert.match(src, /ACCOUNT_PANEL_CLASS\.replace\("overflow-hidden", "overflow-x-hidden overflow-y-auto"\)/);
  assert.match(src, /\$\{POPOVER_PANEL_CLASS\}/);
  // A dropdown menu would keep Tab from its rows.
  assert.doesNotMatch(src, /DropdownMenu/);
  // The cover that holds the live wallpaper still while the menu is open.
  assert.match(src, /open && createPortal\(<div aria-hidden="true" className="fixed inset-0 z-40"/);
  // The mode is saved for the person, so Settings, the Market and the native apps follow it.
  assert.match(src, /\/api\/v1\/themes\/active/);
  // The picture and name follow the profile page.
  assert.match(src, /"avatar-updated"/);
  assert.match(src, /"name-updated"/);
});

test('the phone sheet is the shared account sheet with the notifications and Edit home', () => {
  const src = read('src/components/layout/youeye-button.tsx');
  assert.match(src, /<AccountSheet/);
  assert.match(src, /accountItems\(\{ surface: "sheet", apps: true, notifications: true, editHome: !!onEditHome \}\)/);
  assert.match(src, /notifications=\{<NotificationBell embedded inSheet /);
  assert.match(src, /<AccountLocaleProvider locale=\{locale\}>/);
});

test("Show me around follows settings for dashboard people on both surfaces", () => {
  for (const surface of ["sheet", "panel"] as const) {
    for (const baseUrl of ["", "https://box.example.test/"]) {
      const items = accountItems({ surface, baseUrl, appSettings: { name: "Notes", href: "/notes" } });
      assert.deepEqual(items[items.findIndex(item => item.key === "app-settings") + 1],
        { key: "walkthrough", kind: "link", href: baseUrl.replace(/\/$/, "") + "/?walkthrough=1" });
      assert.equal(accountItems({ surface, baseUrl, hasUserContext: false }).length, 2);
    }
  }
});
