// Only an app's own notifications show in its style; YouEye's notices about an app are YouEye's standard row.
//   node --import tsx --test tests/notification-surface.spec.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseNotificationSurface,
  groupAppIds,
  notificationGroup,
  notificationSender,
  storedSurfaceId,
  STANDARD_ROW_SURFACE,
} from "../src/lib/notifications/surface";

const surface = (id: string) => ({ surface_id: id, embed_path: `/embed/notification/${id}` });
const notes = { notes: [surface("reminder"), surface("checklist")] };

test("a bridge notice carrying the app id of an app with a surface gets none", () => {
  assert.equal(chooseNotificationSurface({ appId: "notes", sender: "youeye", surfaceId: null }, notes), undefined);
  assert.equal(chooseNotificationSurface({ appId: "ye-notes", sender: "youeye" }, notes), undefined);
});

test("the app's own notification gets its first surface, or the one it named", () => {
  assert.equal(chooseNotificationSurface({ appId: "notes", sender: "app", surfaceId: null }, notes)?.surface_id, "reminder");
  assert.equal(chooseNotificationSurface({ appId: "ye-notes", sender: "app" }, notes)?.surface_id, "reminder");
  assert.equal(chooseNotificationSurface({ appId: "notes", sender: "app", surfaceId: "checklist" }, notes)?.surface_id, "checklist");
});

test("surface_id: null asks for the standard row", () => {
  assert.equal(chooseNotificationSurface({ appId: "notes", sender: "app", surfaceId: STANDARD_ROW_SURFACE }, notes), undefined);
});

test("an unknown surface id falls back to the first, and is reported", () => {
  const reported: string[] = [];
  const chosen = chooseNotificationSurface({ appId: "notes", sender: "app", surfaceId: "gone" }, notes, (app, id) => reported.push(`${app}/${id}`));
  assert.equal(chosen?.surface_id, "reminder");
  assert.deepEqual(reported, ["notes/gone"]);
});

test("rows made before senders were recorded, and apps without a surface, get the standard row", () => {
  assert.equal(chooseNotificationSurface({ appId: "notes", sender: null, surfaceId: null }, notes), undefined);
  assert.equal(chooseNotificationSurface({ appId: "notes" }, notes), undefined);
  assert.equal(chooseNotificationSurface({ appId: "cinema", sender: "app" }, notes), undefined);
  assert.equal(chooseNotificationSurface({ appId: null, sender: "app" }, notes), undefined);
});

test("the sender for each way a POST authenticates", () => {
  assert.deepEqual(notificationSender({ bridge: true }), { sender: "youeye" });
  assert.deepEqual(notificationSender({ bridge: false }), { sender: "youeye" }, "a plain browser session");
  assert.deepEqual(notificationSender({ bridge: false, serviceApp: "notes" }), { sender: "app", appId: "notes" });
  assert.deepEqual(notificationSender({ bridge: false, actingApp: "wiki" }), { sender: "app", appId: "wiki" }, "a session on the app's own origin");
  assert.deepEqual(notificationSender({ bridge: true, serviceApp: "notes" }), { sender: "youeye" }, "the bridge is never an app");
});

test("what is stored for surface_id", () => {
  assert.equal(storedSurfaceId({}), null);
  assert.equal(storedSurfaceId({ surface_id: undefined }), null);
  assert.equal(storedSurfaceId({ surface_id: null }), STANDARD_ROW_SURFACE);
  assert.equal(storedSurfaceId({ surface_id: " checklist " }), "checklist");
  assert.equal(storedSurfaceId({ surface_id: "" }), null);
  assert.equal(storedSurfaceId({ surface_id: 7 }), null, "tolerant: not a string is the default");
  assert.equal(storedSurfaceId({ surface_id: "x".repeat(500) })?.length, 120);
});

test("the group rule: the app id without ye-, YouEye for no app or system", () => {
  assert.equal(notificationGroup("ye-notes"), "notes");
  assert.equal(notificationGroup("notes"), "notes");
  assert.equal(notificationGroup(null), "youeye");
  assert.equal(notificationGroup("system"), "youeye");
  assert.equal(notificationGroup("ye-system"), "youeye");
  assert.deepEqual(groupAppIds("notes"), { appIds: ["notes", "ye-notes"], includeNull: false });
  assert.deepEqual(groupAppIds("ye-notes"), { appIds: ["notes", "ye-notes"], includeNull: false });
  assert.deepEqual(groupAppIds("youeye"), { appIds: ["system", "youeye"], includeNull: true });
});
