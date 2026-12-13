// Ctrl+K (Cmd+K on a Mac) opens the drawer's search on the dashboard, in the Control Panel and inside the overlays.
import assert from "node:assert/strict";
import test from "node:test";
import { isDrawerSearchShortcut } from "../../shared/drawer-shortcut";

const key = (extra: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }>) =>
  ({ key: "k", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });

test("Ctrl+K on Windows and Linux, Cmd+K on a Mac, nothing else", () => {
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true }), "Win32"), true);
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true, key: "K" }), "Linux x86_64"), true);
  assert.equal(isDrawerSearchShortcut(key({ metaKey: true }), "Win32"), false);
  assert.equal(isDrawerSearchShortcut(key({ metaKey: true }), "MacIntel"), true);
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true }), "MacIntel"), false);
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true, shiftKey: true }), "Win32"), false);
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true, altKey: true }), "Win32"), false);
  assert.equal(isDrawerSearchShortcut(key({ ctrlKey: true, key: "j" }), "Win32"), false);
  assert.equal(isDrawerSearchShortcut(key({}), "Win32"), false);
});
