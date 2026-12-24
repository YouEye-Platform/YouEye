import test from "node:test";
import assert from "node:assert/strict";
import { changeAskedFor, createLostAnswers, createReads } from "../src/components/settings-shell/section-reads";
import { setUpSoon } from "../src/components/settings-shell/app-connections-model";

test("an answer asked for earlier never replaces a later one, or a change made since", () => {
  const reads = createReads();
  const [first, second, third] = [reads.begin(), reads.begin(), reads.begin()];
  assert.equal(second.counts(), true);
  assert.equal(first.counts(), false, "asked before the one shown");
  assert.equal(first.failed(), false, "its failure says nothing about what is shown");
  assert.equal(third.failed(), true, "nothing newer was asked for");
  assert.equal(third.counts(), true);

  const before = reads.begin();
  reads.changed();
  assert.equal(before.counts(), false, "asked before the change");
  assert.equal(before.failed(), false);
  assert.equal(reads.begin().counts(), true);
});

test("a connection is asked about again only while the box sets it up by itself", () => {
  const connection = { id: "b", from: "a", to: "c", direction: "one-way" as const, active: true };
  assert.equal(setUpSoon(connection), false);
  assert.equal(setUpSoon({ ...connection, rewirePending: true }), true);
  assert.equal(setUpSoon({ ...connection, rewirePending: true, settingUp: true }), true);
  assert.equal(setUpSoon({ ...connection, rewirePending: true, waitingFor: "a" }), false, "nothing happens until the app is started");
});

/** A section's changes, with what it would show. */
function section() {
  const shown = { errors: {} as Record<string, string>, unsure: false };
  const turns: string[] = [];
  const changes = createLostAnswers<Record<string, boolean>>((errors, unsure) => Object.assign(shown, { errors, unsure }));
  const fail = (key: string, on: boolean, answer: { ok: boolean; status: number } | null = null, error = `${key}?`) => changes.failed({
    key, error, answer, made: (now) => now[key] === on, turned: (made) => turns.push(`${key} ${made}`) });
  return { shown, changes, fail, turns };
}
const busy = { ok: false, status: 409 };

test("a change whose answer was lost is looked for until the box has it, however long that takes", () => {
  const { shown, changes, fail, turns } = section();
  changes.begin("gpu");
  fail("gpu", true);
  for (let look = 0; look < 200; look += 1) changes.seen({ gpu: false });
  assert.deepEqual(shown, { errors: { gpu: "gpu?" }, unsure: true });
  changes.seen({ gpu: true });
  assert.deepEqual(shown.errors, {});
  for (let look = 0; look < 12; look += 1) changes.seen({ gpu: true });
  assert.deepEqual([shown.unsure, turns], [false, ["gpu true"]]);
});

test("a refusal is looked at once and stays said until the next change", () => {
  const { shown, changes, fail } = section();
  changes.begin("gpu");
  fail("gpu", true, busy);
  assert.equal(shown.unsure, true);
  changes.seen({ gpu: false });
  assert.deepEqual(shown, { errors: { gpu: "gpu?" }, unsure: false });
  changes.begin("usb");
  assert.deepEqual(shown.errors, {});
});

test("asked for again while the first try is unknown: a refusal says nothing about that one", () => {
  const { shown, changes, fail } = section();
  changes.begin("gpu");
  fail("gpu", true);
  changes.seen({ gpu: false });
  changes.begin("gpu");
  fail("gpu", true, busy, "busy");
  for (let look = 0; look < 20; look += 1) changes.seen({ gpu: false });
  assert.deepEqual(shown, { errors: { gpu: "busy" }, unsure: true });
  changes.seen({ gpu: true });
  assert.deepEqual(shown.errors, {});
});

test("a change taken back after it was seen is said again", () => {
  const { shown, changes, fail, turns } = section();
  changes.begin("only");
  fail("only", true);
  changes.seen({ only: true });
  assert.deepEqual(shown, { errors: {}, unsure: true });
  changes.seen({ only: false });
  assert.deepEqual([shown.errors, shown.unsure, turns], [{ only: "only?" }, true, ["only true", "only false"]]);
});

test("an answer that does not tell whether a change was made says nothing of it", () => {
  const shown = { errors: {} as Record<string, string>, unsure: false };
  const changes = createLostAnswers<{ list: string[] | null }>((errors, unsure) => Object.assign(shown, { errors, unsure }));
  changes.begin("revoke");
  changes.failed({ key: "revoke", error: "revoke?", answer: null, made: ({ list }) => list ? !list.includes("a") : undefined });
  changes.seen({ list: null });
  assert.deepEqual(shown, { errors: { revoke: "revoke?" }, unsure: true });
  changes.seen({ list: [] });
  assert.deepEqual(shown.errors, {});
  changes.seen({ list: null });
  assert.deepEqual(shown.errors, {});
  changes.seen({ list: ["a"] });
  assert.deepEqual(shown.errors, { revoke: "revoke?" });
});

test("a change once found made says no more after the next one, whatever that makes of it", () => {
  const { shown, changes, fail, turns } = section();
  changes.begin("approve");
  fail("approve", true);
  changes.seen({ approve: true });
  changes.begin("disconnect");
  // Still looked at: the box may take it back too, and the section then shows so, without the old error.
  changes.seen({ approve: true });
  assert.deepEqual([shown, turns], [{ errors: {}, unsure: true }, ["approve true"]]);
  changes.seen({ approve: false });
  assert.deepEqual([shown, turns], [{ errors: {}, unsure: false }, ["approve true", "approve false"]]);

  // The same when the other change was made in another section, or before this one was found.
  for (const early of [true, false]) {
    changes.begin("only");
    fail("only", true);
    if (early) changeAskedFor();
    changes.seen({ only: true });
    if (!early) changeAskedFor();
    changes.seen({ only: false });
    assert.deepEqual(shown, { errors: {}, unsure: false });
  }

  // Taken back by the box, and then something else is changed: no more of it.
  changes.begin("only");
  fail("only", true);
  changes.seen({ only: true });
  changes.seen({ only: false });
  assert.deepEqual(shown.errors, { only: "only?" });
  changes.begin("disconnect");
  assert.deepEqual(shown, { errors: {}, unsure: false });

  // One still unknown stays, also when something is changed elsewhere on the page.
  changes.begin("gpu");
  fail("gpu", true);
  changes.begin("usb");
  fail("usb", true);
  changes.seen({ gpu: false, usb: true });
  changeAskedFor();
  changes.seen({ gpu: false, usb: false });
  assert.deepEqual(shown, { errors: { gpu: "gpu?" }, unsure: true });

  // Pressed again after the box took it back, a refusal is one.
  changes.begin("only");
  fail("only", true);
  changes.seen({ gpu: true, only: true });
  changes.seen({ gpu: true, only: false });
  changes.begin("only");
  fail("only", true, busy, "busy");
  changes.seen({ gpu: true, only: false });
  assert.deepEqual(shown, { errors: { only: "busy" }, unsure: true }, "the other one is looked at still");
  for (let look = 0; look < 12; look += 1) changes.seen({ gpu: true, only: false });
  assert.deepEqual(shown, { errors: { only: "busy" }, unsure: false });
});

test("several changes of a section are looked for at the same time, each with its own error", () => {
  const { shown, changes, fail } = section();
  changes.begin("signIn");
  fail("signIn", true);
  changes.begin("save");
  assert.deepEqual(shown.errors, { signIn: "signIn?" });
  fail("save", true, busy);
  changes.seen({ signIn: true, save: false });
  assert.deepEqual(shown.errors, { save: "save?" });
  changes.quiet();
  assert.deepEqual(shown.errors, {});
});

test("a change somebody else's came before can't be made any more: it is no longer looked for", () => {
  const { shown, changes, fail } = section();
  changes.begin("save");
  fail("save", true);
  changes.seen({ save: false });
  assert.equal(shown.unsure, true);
  // What is shown from now on is somebody else's: the error is said of the answer that tells, and goes with the next.
  changes.tooLate("save", true);
  assert.deepEqual(shown, { errors: { save: "save?" }, unsure: true });
  changes.seen({ save: false });
  assert.deepEqual(shown, { errors: {}, unsure: false });

  // One the person has to know of stays said, as a refusal does, and is not asked about either.
  changes.begin("only");
  fail("only", true);
  changes.seen({ only: false });
  changes.tooLate("only", false);
  changes.seen({ only: false });
  assert.deepEqual(shown, { errors: { only: "only?" }, unsure: false });
  changes.begin("usb");
  assert.deepEqual(shown.errors, {});

  // Found made, or one there is nothing of: nothing changes.
  changes.begin("gpu");
  fail("gpu", true);
  changes.seen({ gpu: true });
  changes.tooLate("gpu", true);
  changes.tooLate("none", true);
  assert.deepEqual(shown, { errors: {}, unsure: true });
});

test("refused, and not known whether there was anything to change: the first answer that tells says it", () => {
  for (const there of [true, false]) {
    const shown = { errors: {} as Record<string, string>, unsure: false };
    const changes = createLostAnswers<{ list: string[] | null }>((errors, unsure) => Object.assign(shown, { errors, unsure }));
    changes.begin("revoke");
    changes.failed({ key: "revoke", error: "revoke?", answer: { ok: false, status: 503 }, unread: true, made: ({ list }) => list ? !list.length : undefined });
    for (let look = 0; look < 20; look += 1) changes.seen({ list: null });
    assert.deepEqual(shown, { errors: { revoke: "revoke?" }, unsure: true });
    changes.seen({ list: there ? ["a"] : [] });
    assert.deepEqual(shown, { errors: there ? { revoke: "revoke?" } : {}, unsure: false });
    // Settled: given again later, it is no old error.
    changes.seen({ list: [] });
    changes.seen({ list: ["a"] });
    assert.deepEqual(shown.errors, there ? { revoke: "revoke?" } : {});
  }
});

test("refused twice before an answer tells: the first that does still settles it", () => {
  const shown = { errors: {} as Record<string, string>, unsure: false };
  const changes = createLostAnswers<{ list: string[] | null }>((errors, unsure) => Object.assign(shown, { errors, unsure }));
  for (let tries = 0; tries < 2; tries += 1) {
    changes.begin("revoke");
    changes.failed({ key: "revoke", error: "revoke?", answer: { ok: false, status: 503 }, unread: true, made: ({ list }) => list ? !list.length : undefined });
    changes.seen({ list: null });
  }
  changes.seen({ list: ["a"] });
  assert.deepEqual(shown, { errors: { revoke: "revoke?" }, unsure: false });
});
