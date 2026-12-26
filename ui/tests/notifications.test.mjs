import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

// Notifications: the bell's menu, the phone's sheet and the page share one card: a small header YouEye draws (the
// app, the time, More, ×) outside the body, which is the app's embed only for the app's own notification.
// Run: node --test tests/notifications.test.mjs
const root = process.env.UI_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('notification embed is on the ONE <UnifiedEmbed kind="notification"> (hand-rolled iframe gone)', () => {
  const e = read('src/components/notifications/notification-surface-embed.tsx');
  assert.match(e, /from "@\/components\/embeds\/unified-embed"/);
  assert.match(e, /kind="notification"/);
  assert.match(e, /timeout=\{3000\}/);            // 3s → fallback
  assert.doesNotMatch(e, /youeye-embed-ready/);   // no youeye-embed-* protocol
  assert.doesNotMatch(e, /addEventListener\("message"/);
  assert.match(e, /fallback=\{fallback\}/);        // never silent
  assert.match(e, /max: maxHeight/);               // 220 in the menu, 260 on the page
});

test("the app's notification page gets the notification's own title and message (apps cannot read the inbox)", () => {
  const e = read('src/components/notifications/notification-surface-embed.tsx');
  assert.match(e, /notification_id: notificationId,\s*surface_id: surface\.surface_id,\s*title: title\.slice\(0, MAX_MESSAGE\),\s*\.\.\.\(message \? \{ message: message\.slice\(0, MAX_MESSAGE\) \} : \{\}\)/);
  const i = read('src/components/notifications/notification-item.tsx');
  assert.match(i, /<NotificationSurfaceEmbed\s+notificationId=\{notif\.id\}\s+title=\{notif\.title\}\s+message=\{notif\.message\}/);
  // The inbox stays a browser-session route: an app's token cannot list it, clear it or read it.
  const api = read('src/app/api/v1/notifications/route.ts');
  assert.match(api, /async function resolveInboxUserId\(\)[\s\S]*?getSession\(\)/);
  for (const route of ['clear', 'read']) {
    const r = read(`src/app/api/v1/notifications/${route}/route.ts`);
    assert.match(r, /const session = await getSession\(\);\s*if \(!session\) return NextResponse\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\)/);
    assert.doesNotMatch(r, /resolveServiceAuth|x-youeye-app/i);
  }
});

test('each card: a header YouEye draws (app, time, new dot, More, ×) above the body, outside any embed', () => {
  const i = read('src/components/notifications/notification-item.tsx');
  const header = i.slice(i.indexOf('const header = ('), i.indexOf('return (\n    <div className="relative">'));
  assert.match(header, /<GroupIcon group=\{group\} meta=\{meta\} \/>/);
  assert.match(header, /\{appName\}/);
  assert.match(header, /<time /);
  assert.match(header, /unread && <span role="img" aria-label=\{t\("new"\)\}/);
  assert.match(header, /aria-haspopup="menu"/);
  assert.match(header, /onClick=\{\(event\) => \{ event\.stopPropagation\(\); clearByButton\(\); \}\}/);
  assert.doesNotMatch(header, /NotificationSurfaceEmbed/);
  assert.match(i, /\{header\}\s*\{body\}/);                     // the body below, at the full width
  assert.match(i, /event\.key === "Delete" \|\| event\.key === "Backspace"/);
  assert.match(i, /touch-pan-y/);                               // a vertical move scrolls
  assert.match(i, /settle\(\{ offset: d\.dx, size: width, velocity: vx \}\)/); // a third, or a flick
  assert.match(i, /if \(prefersReducedMotion\(\)\) return done\(\)/);
});

test('the bell opens the UI-owned overlay; the menu groups cards by app with Clear all, Undo and no Mark all read', () => {
  const b = read('src/components/layout/notification-bell.tsx');
  assert.match(b, /PlatformOverlayFrame/);
  assert.match(b, /kind="notifications"/);
  assert.match(b, /preload=\{prewarm\}/);
  assert.match(b, /<NotificationFeed/);
  assert.match(b, /<UndoBar/);
  assert.match(b, /t\("clearAll"\)/);
  assert.doesNotMatch(b, /markAllRead|method: "PUT"|method: "DELETE"/);
  assert.doesNotMatch(b, /slice\(0, 3\)/);                     // the phone's sheet shows the same groups
  // Opening reads what it shows, up to the newest shown; closing sends a clear waiting for Undo.
  assert.match(b, /sendBulk\("read", \{ all: true, before: list\[0\]\.createdAt \}\)/);
  assert.match(b, /if \(!nextActive\) \{[\s\S]*?flush\(\)/);
  const embed = read('src/app/embed/notifications/page.tsx');
  assert.match(embed, /w-\[min\(420px,calc\(100vw-24px\)\)\]/);
  // Inside an app's embed (the app's header loads the panel there too) it loads nothing: no list, no app embeds again.
  assert.match(embed, /\(\) => window\.parent !== window\.top/);
  assert.match(embed, /if \(nested !== false\) return null;/);
});

test('clears wait six seconds for Undo, then go with keepalive; pagehide and unmount send them', () => {
  const a = read('src/components/notifications/use-notification-actions.ts');
  assert.match(a, /keepalive: true/);
  assert.match(a, /addEventListener\("pagehide", onPageHide\)/);
  assert.match(a, /removeEventListener\("pagehide", onPageHide\);\s*queue\.flush\(\);/);
  assert.match(a, /useFlip\(rootRef, \{ name: "reflow" \}\)/);
  const q = read('src/lib/notifications/undo-queue.ts');
  assert.match(q, /export const UNDO_MS = 6000/);
  // Queued before the cards slide away (a page that goes away meanwhile still sends it); a failed clear brings the
  // cards back; turning apps off and on is saved in order.
  assert.ok(a.indexOf('queue.push({\n      message,\n      commit: () => {\n        void sendBulk("clear"') < a.indexOf('exit(ids, new Set(swiped)'));
  assert.match(a, /if \(!res\) reveal\(\)/);
  assert.match(a, /appSaves\.current\.then\(\(\) => sendAppOff\(app, value\)\)/);
  // An app already off is not turned off again, and Undo puts back how it was (never simply "on").
  assert.match(a, /const wasOff = isOffNow\.current\(app\);\s*if \(wasOff\) return;/);
  assert.match(a, /revert: \(\) => \{ void saveAppOff\(app, wasOff\); \}/);
  assert.match(a, /changed\.get\(app\) \?\? off\.includes\(app\)/);
});

test('a card opens only a web address or a dashboard path (a stored javascript: link never runs)', () => {
  for (const file of ['src/components/layout/notification-bell.tsx', 'src/components/notifications/notifications-list.tsx']) {
    const src = read(file);
    assert.match(src, /const go = \(link: string\) => \{\s*const url = safeActionUrl\(link\);\s*if \(!url\) return;/, file);
    assert.doesNotMatch(src, /location\.href = link/, file);
  }
  const i = read('src/components/notifications/notification-item.tsx');
  assert.match(i, /const actionUrl = safeActionUrl\(notif\.action\?\.url\);/);
  assert.match(i, /href=\{actionUrl\}/);
  assert.doesNotMatch(i, /href=\{notif\.action/);
  const api = read('src/app/api/v1/notifications/route.ts');
  assert.match(api, /const action = notificationAction\(body\);\s*if \(action === false\)/);
  assert.match(api, /action: shownAction\(notif\.action\)/);
});

test('More offers Turn on for an app that is off; the page forgets cleared rows in what was new at the opening', () => {
  const f = read('src/components/notifications/notification-feed.tsx');
  assert.match(f, /off \? \[\{ key: "on", label: t\("turnOn"/);
  assert.match(f, /moreItems\(g\.group, name, g\.total, handlers, isOff\(g\.group\)\)/);
  const b = read('src/components/layout/notification-bell.tsx');
  assert.match(b, /setAppsOff\(data\.notifications_off\)/);
  assert.match(b, /isOff=\{actions\.isOff\}/);
  const l = read('src/components/notifications/notifications-list.tsx');
  assert.match(l, /if \(ok && !\("ids" in body\)\) setUnreadAtOpen\(\(prev\) => prev && prev\.filter\(\(n\) => !clearCovers\(body, n, isOffRef\.current\)\)\)/);
  // A change saved here counts only until the server's next list (a switch flipped in another list is not hidden).
  const a = read('src/components/notifications/use-notification-actions.ts');
  assert.match(a, /useEffect\(\(\) => \{\s*setChanged\(\(prev\) => \{\s*const settled = \[\.\.\.prev\.keys\(\)\]\.filter\(\(app\) => !savesPending\.current\.get\(app\)\);[\s\S]*?\}, \[off\]\);/);
  // The Control Panel's feed of the same rows leaves an unsafe stored link out too.
  const bridge = read('src/app/api/ui-bridge/settings/[...path]/route.ts');
  assert.equal((bridge.match(/action: shownAction\(n\.action\)/g) ?? []).length, 2);
  assert.doesNotMatch(bridge, /action: n\.action/);
  // The timeline's entry link goes through the same check.
  assert.match(read('src/components/timeline/timeline-entry-detail.tsx'), /const actionUrl = safeActionUrl\(entry\.entry\.data\.actionUrl\);/);
  assert.match(l, /\}, actions\.isOff\(group\)\)\}/);
});

test('the Notifications page: the same cards by day, All/Unread, From, search, Clear all, the app switches', () => {
  const l = read('src/components/notifications/notifications-list.tsx');
  assert.match(l, /<NotificationItem/);
  assert.match(l, /daySections\(shown, \{ timeZone \}\)/);
  assert.match(l, /embedMaxHeight=\{260\}/);
  assert.match(l, /params\.set\("app", from\)/);
  assert.match(l, /readFilter === "unread" \? \(unreadAtOpen \?\? \[\]\)/); // what was new when the page opened
  assert.match(l, /id="apps"/);
  // Searching or on Unread, a group's clear takes only the cards shown, and its label counts those.
  assert.match(l, /if \(onlyShown\) actions\.clear\(items, \{ ids: items\.map\(\(n\) => n\.id\) \}/);
  assert.match(l, /moreItems\(group, nameOf\(group\), groupCount\(group\)/);
  assert.match(l, /actions\.setAppOff\(app, off\)/);
  assert.doesNotMatch(l, /typeFilter|markAllRead|deleteRead/);
});
