import assert from "node:assert/strict";
import { getUserWidgets, saveUserWidgets } from "../../src/lib/db/queries/widgets";
import { cleanup, writeBeforePages } from "./widgets-db";

async function main() {
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  const layout = [{ widgetType: "greeting", positionX: 30, positionY: 32, width: 35, height: 8, settings: { greetingPreset: "terminal" } }];
  try {
    const saved = await saveUserWidgets(owner, layout);
    const separate = await saveUserWidgets(other, layout);
    for (const invalid of [undefined, {}, null, [null], [{ ...layout[0], width: "35" }], [{ ...layout[0], settings: [] }], [{ ...layout[0], height: NaN }]]) {
      await assert.rejects(saveUserWidgets(owner, invalid as never));
      assert.deepEqual(await getUserWidgets(owner), saved);
    }
    console.log("PASS malformed layouts preserve saved rows and IDs");
    await assert.rejects(saveUserWidgets(owner, [{ ...layout[0], width: -1 }]));
    assert.deepEqual(await getUserWidgets(owner), saved);
    console.log("PASS database insertion failure rolls back deletion");
    const first = [{ ...layout[0], settings: { greetingPreset: "first" } }];
    const second = [{ ...layout[0], settings: { greetingPreset: "second" } }];
    await Promise.all([saveUserWidgets(owner, first), saveUserWidgets(owner, second)]);
    const current = await getUserWidgets(owner);
    assert.equal(current.length, 1);
    assert.ok(["first", "second"].includes(current[0].settings.greetingPreset as string));
    assert.deepEqual(await getUserWidgets(other), separate);
    console.log("PASS concurrent replacements remain complete and account scoped");
    assert.deepEqual(await saveUserWidgets(owner, []), []);
    console.log("PASS explicit empty layout remains supported");

    // Pages (the desktop home): a layout saved before them reads back on the first page, as it was.
    const before = crypto.randomUUID();
    const oldBox = { widgetType: "clock", positionX: 82, positionY: 5, width: 14, height: 6 };
    await writeBeforePages(before, [oldBox]);
    const read = await getUserWidgets(before);
    assert.equal(read.length, 1);
    assert.equal(read[0].page, 0);
    assert.deepEqual(
      { widgetType: read[0].widgetType, positionX: read[0].positionX, positionY: read[0].positionY, width: read[0].width, height: read[0].height },
      oldBox,
    );
    console.log("PASS a layout saved before pages reads back on page 0 with the same box");
    const three = [0, 1, 2].map((page) => ({ ...layout[0], page, settings: { greetingPreset: `p${page}` } }));
    const savedThree = await saveUserWidgets(owner, three);
    assert.deepEqual(savedThree.map((w) => w.page), [0, 1, 2]);
    assert.deepEqual((await getUserWidgets(owner)).map((w) => [w.settings.greetingPreset, w.page]).sort(), [["p0", 0], ["p1", 1], ["p2", 2]]);
    console.log("PASS three pages round-trip");
    const gap = [{ ...layout[0], page: 0, settings: { at: "a" } }, { ...layout[0], page: 2, settings: { at: "c" } }, { ...layout[0], page: 3, settings: { at: "d" } }];
    await saveUserWidgets(owner, gap);
    assert.deepEqual((await getUserWidgets(owner)).map((w) => [w.settings.at, w.page]).sort(), [["a", 0], ["c", 1], ["d", 2]]);
    console.log("PASS a save with an empty middle page closes the gap");
    await assert.rejects(saveUserWidgets(owner, [{ ...layout[0], page: -1 }]));
    await assert.rejects(saveUserWidgets(owner, [{ ...layout[0], page: 1.5 }]));
    console.log("PASS a broken page number is refused");
    const keyed = [0, 1, 2].map((page) => ({ ...layout[0], page, settings: { homeKey: `k${page}` } }));
    await saveUserWidgets(owner, keyed);
    // A page open since before pages saves without them: each widget stays on its page, a new one goes on page 1.
    const stale = [...keyed.map((w) => ({ ...w, page: undefined })), { ...layout[0], settings: { homeKey: "new" } }];
    await saveUserWidgets(owner, stale);
    assert.deepEqual((await getUserWidgets(owner)).map((w) => [w.settings.homeKey, w.page]).sort(), [["k0", 0], ["k1", 1], ["k2", 2], ["new", 0]]);
    console.log("PASS a save without pages keeps each widget on its saved page");
  } finally {
    await cleanup();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
