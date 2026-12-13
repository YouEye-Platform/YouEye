// The menu's pieces as pure modules: bulk bodies and their conditions, groups, the undo queue, day sections, the
// off list and the "Which apps may notify you" list.
//   node --import tsx --test tests/notification-menu.spec.ts
import assert from "node:assert/strict";
import test from "node:test";
import { bulkConditions, parseBulkBody } from "../src/lib/notifications/bulk";
import { groupForMenu } from "../src/lib/notifications/groups";
import { createUndoQueue } from "../src/lib/notifications/undo-queue";
import { cardTime, dayHeading, dayKey, daySections, shiftDay } from "../src/lib/notifications/days";
import { manifestAsksToNotify, normalizeOff, notifyingApps, parseNotificationsOff, withGroupOff } from "../src/lib/notifications/prefs";

const ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

test("bulk bodies: ids, an app's group or all, each with or without before", () => {
  const parse = (body: unknown) => {
    const parsed = parseBulkBody(body);
    assert.ok(parsed.ok, JSON.stringify(body));
    return bulkConditions("u1", parsed.request);
  };
  assert.deepEqual(parse({ ids: [ID, ID] }), { userId: "u1", visibleOnly: false, ids: [ID] });
  assert.deepEqual(parse({ app: "ye-notes" }), { userId: "u1", visibleOnly: true, appIds: ["notes", "ye-notes"], includeNull: false });
  assert.deepEqual(parse({ app: "youeye" }), { userId: "u1", visibleOnly: true, appIds: ["system", "youeye"], includeNull: true });
  assert.deepEqual(parse({ all: true }), { userId: "u1", visibleOnly: true });
  // before: the newest shown row itself counts (the browser's time has milliseconds, the database's microseconds)
  const before = "2026-12-13T09:40:00.123Z";
  assert.equal(parse({ all: true, before }).createdBefore?.toISOString(), "2026-12-13T09:40:00.124Z");
  assert.equal(parse({ app: "notes", before }).createdBefore?.toISOString(), "2026-12-13T09:40:00.124Z");
  assert.equal(parse({ ids: [ID], before }).createdBefore?.toISOString(), "2026-12-13T09:40:00.124Z");
});

test("a bulk body with none of ids, app and all, or a bad one, is refused", () => {
  for (const body of [{}, null, [], "all", { before: "2026-12-13T00:00:00Z" }, { all: false }, { ids: [] }, { ids: ["1"] },
    { app: "" }, { app: 3 }, { all: true, app: "notes" }, { all: true, before: "yesterday" }, { ids: Array(501).fill(ID) }]) {
    assert.equal(parseBulkBody(body).ok, false, JSON.stringify(body));
  }
});

const n = (id: string, appId: string | null, at: string) => ({ id, appId, createdAt: at });

test("groups: in the order of each group's newest, two shown, YouEye's notices in the app's group, system under YouEye", () => {
  const list = [
    n("1", "notes", "09:40"), n("2", null, "08:15"), n("3", "ye-notes", "03:12"), n("4", "weather", "03:10"),
    n("5", "notes", "02:00"), n("6", "system", "01:00"), n("7", "notes", "00:30"),
  ];
  const groups = groupForMenu(list, { counts: { notes: 9 } });
  assert.deepEqual(groups.map((g) => g.group), ["notes", "youeye", "weather"]);
  const notes = groups[0];
  assert.deepEqual(notes.items.map((i) => i.id), ["1", "3", "5", "7"], "the update notice about Notes sits with Notes");
  assert.deepEqual(notes.shown.map((i) => i.id), ["1", "3"]);
  assert.equal(notes.more, 2);
  assert.equal(notes.total, 9, "Clear N counts what the box has");
  assert.deepEqual(groups[1].items.map((i) => i.id), ["2", "6"]);
  assert.equal(groups[1].more, 0);
  assert.equal(groups[2].total, 1);
  const opened = groupForMenu(list, { expanded: new Set(["notes"]) });
  assert.equal(opened[0].shown.length, 4);
  assert.equal(opened[0].more, 0);
});

function fakeTimers() {
  const due: Array<{ fn: () => void; handle: number }> = [];
  let next = 1;
  return {
    timers: {
      set: (fn: () => void) => { const handle = next++; due.push({ fn, handle }); return handle; },
      clear: (handle: unknown) => { const i = due.findIndex((d) => d.handle === handle); if (i >= 0) due.splice(i, 1); },
    },
    run: () => due.splice(0).forEach((d) => d.fn()),
    count: () => due.length,
  };
}

test("undo queue: Undo puts it back unsent, the six seconds send it, closing sends it, a second clear sends the first", () => {
  const clock = fakeTimers();
  const queue = createUndoQueue({ timers: clock.timers });
  const log: string[] = [];
  const change = (name: string) => ({ message: name, commit: () => log.push(`sent ${name}`), revert: () => log.push(`back ${name}`) });
  let notified = 0;
  queue.subscribe(() => notified++);

  queue.push(change("a"));
  assert.equal(queue.pending?.message, "a");
  assert.equal(queue.undo(), true);
  assert.deepEqual(log, ["back a"]);
  assert.equal(queue.pending, null);
  assert.equal(clock.count(), 0, "its timer is gone");
  assert.equal(queue.undo(), false);

  queue.push(change("b"));
  clock.run();
  assert.deepEqual(log, ["back a", "sent b"]);
  assert.equal(queue.pending, null);

  queue.push(change("c"));
  queue.flush(); // the menu closed, or the page went away
  assert.deepEqual(log.slice(2), ["sent c"]);
  queue.flush();
  assert.equal(log.length, 3, "sent once");

  queue.push(change("d"));
  queue.push(change("e"));
  assert.deepEqual(log.slice(3), ["sent d"], "a second clear sends the first");
  assert.equal(queue.undo(), true);
  assert.deepEqual(log.slice(4), ["back e"]);
  clock.run();
  assert.equal(log.length, 5, "the first's timer does not send it twice");
  assert.ok(notified >= 6);
});

test("day sections: Today, Yesterday, then dates, at midnight in a zone other than UTC", () => {
  const timeZone = "Pacific/Auckland"; // UTC+13 in December
  const now = new Date("2026-12-13T10:30:00Z"); // 23:30 on the 13th in Auckland
  const at = (iso: string) => ({ createdAt: iso });
  const list = [
    at("2026-12-13T10:59:00Z"), // 23:59 on the 13th: today
    at("2026-12-12T11:00:00Z"), // 00:00 on the 13th: today
    at("2026-12-12T10:59:59Z"), // 23:59:59 on the 12th: yesterday
    at("2026-12-11T11:00:00Z"), // 00:00 on the 12th: yesterday
    at("2026-12-11T10:00:00Z"), // the 11th
    at("2025-12-30T10:00:00Z"), // last year
  ];
  const sections = daySections(list, { now, timeZone });
  assert.deepEqual(sections.map((s) => [s.key, s.kind, s.items.length]), [
    ["2026-12-13", "today", 2], ["2026-12-12", "yesterday", 2], ["2026-12-11", "date", 1], ["2025-12-30", "date", 1],
  ]);
  // In UTC the same instants fall on other days.
  assert.deepEqual(daySections(list, { now, timeZone: "UTC" }).map((s) => [s.key, s.items.length]),
    [["2026-12-13", 1], ["2026-12-12", 2], ["2026-12-11", 2], ["2025-12-30", 1]]);
  assert.equal(dayKey(new Date("2026-03-29T00:30:00Z"), "Europe/Berlin"), "2026-03-29");
  assert.equal(shiftDay("2026-03-01", -1), "2026-02-28");
  assert.equal(shiftDay("2027-01-01", -1), "2026-12-31");
  assert.equal(dayHeading("2026-12-11", { now, timeZone, locale: "en-GB" }), "Friday 11 December");
  assert.match(dayHeading("2025-12-30", { now, timeZone, locale: "en-GB" }), /2025/);
});

test("the time on a card: the clock today, yesterday, a weekday this week, else a date", () => {
  const timeZone = "America/New_York";
  const now = new Date("2026-12-13T15:00:00Z"); // 10:00 Sunday in New York
  const today = cardTime("2026-12-13T14:40:00Z", { now, timeZone, locale: "en-GB" });
  assert.equal(today.kind, "time");
  assert.match(today.text, /^0?9:40$/);
  assert.deepEqual(cardTime("2026-12-13T04:00:00Z", { now, timeZone, locale: "en-GB" }), { kind: "yesterday", text: "" });
  assert.deepEqual(cardTime("2026-12-08T15:00:00Z", { now, timeZone, locale: "en-GB" }), { kind: "weekday", text: "Tue" });
  assert.equal(cardTime("2026-12-01T15:00:00Z", { now, timeZone, locale: "en-GB" }).kind, "date");
});

test("the off list: groups only, never YouEye, turned off and on", () => {
  assert.deepEqual(parseNotificationsOff({ notifications: { off: ["ye-wiki", "wiki", "notes", "system", "", 4] } }), ["notes", "wiki"]);
  assert.deepEqual(parseNotificationsOff({ notifications: "x" }), []);
  assert.deepEqual(parseNotificationsOff(null), []);
  assert.deepEqual(normalizeOff(["youeye", "Cinema"]), ["Cinema"]);
  assert.deepEqual(withGroupOff(["notes"], "ye-wiki", true), ["notes", "wiki"]);
  assert.deepEqual(withGroupOff(["notes", "wiki"], "wiki", false), ["notes"]);
  assert.deepEqual(withGroupOff(["notes"], "system", true), ["notes"]);
});

test("which apps may notify you: apps that ask to, that were let, that sent, that are off; never YouEye", () => {
  const apps = [
    { id: "notes", name: "Notes", icon: "notebook", manifest: { accent_color: "#c99a06", surfaces: [{ id: "n", permissions: ["notifications:send"] }] } },
    { id: "ye-wiki", name: "Wiki", icon: null, manifest: { permissions: ["notifications:send"] } },
    { id: "cinema", name: "Cinema", icon: null, manifest: {} },
    { id: "weather", name: "Weather", icon: null, manifest: null },
    { id: "search", name: "Search", icon: null, manifest: {} },
  ];
  assert.equal(manifestAsksToNotify(apps[0].manifest), true);
  assert.equal(manifestAsksToNotify(apps[2].manifest), false);
  const list = notifyingApps({ apps, granted: ["weather"], groups: ["cinema", "youeye"], off: ["wiki", "gone"] });
  assert.deepEqual(list.map((a) => [a.app, a.name, a.off]), [
    ["cinema", "Cinema", false], ["gone", "Gone", true], ["notes", "Notes", false], ["weather", "Weather", false], ["wiki", "Wiki", true],
  ]);
  assert.equal(list.find((a) => a.app === "notes")?.accent_color, "#c99a06");
});

test("a clear of more ids than one request takes goes in several; one failing part fails the clear", async () => {
  const { sendBulk } = await import("../src/components/notifications/use-notification-actions");
  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;
  let failSecond = false;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: failSecond && sent.length === 2 ? 400 : 200 });
  }) as typeof fetch;
  try {
    const ids = Array.from({ length: 1201 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    assert.ok(await sendBulk("clear", { ids, before: "2026-12-13T00:00:00.000Z" }));
    assert.deepEqual(sent.map((b) => (b as { ids: string[] }).ids.length), [500, 500, 201]);
    assert.ok(sent.every((b) => (b as { before?: string }).before === "2026-12-13T00:00:00.000Z"));
    sent.length = 0;
    failSecond = true;
    assert.equal(await sendBulk("clear", { ids }), null);
    sent.length = 0;
    assert.ok(await sendBulk("clear", { all: true }));
    assert.deepEqual(sent, [{ all: true }]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an app's mark: the icon name as the Market keeps it (kebab-case) or as a manifest writes it", async () => {
  const { resolveLucideIcon } = await import("../src/lib/timeline/icon-map");
  const { StickyNote, BookOpen, CloudSun, Package } = await import("lucide-react");
  assert.equal(resolveLucideIcon("sticky-note"), StickyNote);
  assert.equal(resolveLucideIcon("StickyNote"), StickyNote);
  assert.equal(resolveLucideIcon("book-open"), BookOpen);
  assert.equal(resolveLucideIcon("cloud-sun"), CloudSun);
  assert.equal(resolveLucideIcon("no-such-icon"), Package);
  assert.equal(resolveLucideIcon(null), Package);
});

test("an action link is followed only when it is a web address or a dashboard path", async () => {
  const { safeActionUrl, notificationAction, shownAction } = await import("../src/lib/notifications/action-url");
  for (const ok of ["/settings/updates", "/notifications#apps", "https://notes.home.example/n/1", "http://192.0.2.4:8080/x"]) {
    assert.equal(safeActionUrl(ok), ok, ok);
  }
  for (const bad of ["javascript:fetch('/api/v1/x',{method:'POST'})", " JavaScript:alert(1)", "java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>", "vbscript:x", "//evil.example/x", "/\\evil.example", "/\t/evil.example",
    "notes/1", "", "   ", 3, null, undefined, {}, "x".repeat(2049)]) {
    assert.equal(safeActionUrl(bad), null, JSON.stringify(bad));
  }
  assert.equal(notificationAction({}), undefined);
  assert.equal(notificationAction({ actionUrl: "" }), undefined);
  assert.equal(notificationAction({ actionUrl: "  " }), undefined);
  assert.deepEqual(notificationAction({ action: { url: "", label: "Open" } }), { label: "Open" });
  assert.deepEqual(notificationAction({ actionUrl: "/settings/backup" }), { type: "link", url: "/settings/backup" });
  assert.deepEqual(notificationAction({ action: { type: "navigate", url: "/settings", label: "Open", extra: 1 } }),
    { type: "navigate", url: "/settings", label: "Open" });
  assert.deepEqual(notificationAction({ action: { type: "dismiss" } }), { type: "dismiss" });
  for (const body of [{ action: { url: "javascript:alert(1)" } }, { actionUrl: "javascript:alert(1)" }, { action: "x" },
    { action: [] }, { action: { url: 3 } }, { action: { label: {} } }]) {
    assert.equal(notificationAction(body), false, JSON.stringify(body));
  }
  // A row stored by an earlier build: its unsafe link is left out, the rest kept.
  assert.deepEqual(shownAction({ type: "link", url: "javascript:alert(1)", label: "View" }), { type: "link", url: undefined, label: "View" });
  assert.deepEqual(shownAction({ type: "link", url: "/settings" }), { type: "link", url: "/settings" });
  assert.equal(shownAction(null), null);
});

test("a clear of a group or of all covers what was new at the opening up to its time; one by ids only those", async () => {
  const { clearCovers } = await import("../src/components/notifications/use-notification-actions");
  const row = (id: string, appId: string | null, createdAt: string) =>
    ({ id, appId, createdAt, title: "t", message: null, type: "info", read: false, action: null }) as never;
  const before = "2026-12-13T09:40:00.123Z";
  const old = row("1", "ye-notes", "2026-12-13T09:00:00.000Z");
  const atBefore = row("2", "notes", before);
  const later = row("3", "notes", "2026-12-13T09:41:00.000Z");
  const wiki = row("4", "wiki", "2026-12-13T09:00:00.000Z");
  const system = row("5", null, "2026-12-13T09:00:00.000Z");
  assert.deepEqual([old, atBefore, later, wiki, system].map((n) => clearCovers({ app: "notes", before }, n)), [true, true, false, false, false]);
  assert.deepEqual([old, atBefore, later, wiki, system].map((n) => clearCovers({ all: true, before }, n)), [true, true, false, true, true]);
  assert.deepEqual([old, wiki, system].map((n) => clearCovers({ app: "youeye", before }, n)), [false, false, true]);
  assert.deepEqual([old, later].map((n) => clearCovers({ ids: ["3"] }, n)), [false, true]);
  assert.equal(clearCovers({ all: true }, later), true);
  // An app that is off: its own rows stay on the server (hidden), YouEye's notice about it is cleared.
  const off = (group: string) => group === "notes";
  const notice = { ...(old as object), id: "6", sender: "youeye" } as never;
  const own = { ...(old as object), id: "7", sender: "app" } as never;
  assert.deepEqual([own, notice, wiki].map((n) => clearCovers({ all: true, before }, n, off)), [false, true, true]);
});
