// Run against an isolated PostgreSQL database whose name starts with agent_timeline_ and ends with _test:
//   AGENT_TIMELINE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/agent_timeline_test node --import tsx --test tests/timeline-index-database.spec.ts
// Reading a long timeline (lib/db/queries/timeline-index.ts): once the person typed their PIN for an agent, its reads
// open only the entries they answer, however many there are; every filter, order and page answers exactly what opening
// every entry gives (`openAll` below); and the index follows new, changed, deleted and damaged entries and a new PIN.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { NextRequest } from "next/server";
import type { DecryptedTimelineEntry, TimelineEntryData } from "../src/lib/db/queries/timeline";

const databaseUrl = process.env.AGENT_TIMELINE_TEST_DATABASE_URL;
const ISSUER = "https://id.home.example/application/o/youeye-ui/";
const MANY = 1500;

type Options = { collection?: string; limit?: number; offset?: number; app?: string; entryType?: string; tag?: string; from?: string; to?: string; sort?: "asc" | "desc"; privateKey?: CryptoKey };

test("a long timeline is read by its index", { skip: !databaseUrl }, async (t) => {
  if (!databaseUrl || !/^agent_timeline_[a-z0-9_]*test$|^agent_timeline_test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The timeline index database test needs an isolated database (agent_timeline_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import("../src/db");
  const sql = db.$client;
  const requests = await import("../src/lib/agents/timeline-request");
  // Every entry opened, however it is encrypted, ends in one AES decryption; a hybrid one takes an RSA one too.
  const subtle = crypto.subtle;
  const plain = { decrypt: subtle.decrypt.bind(subtle), unwrapKey: subtle.unwrapKey.bind(subtle) };
  const count = { aes: 0, rsa: 0 };
  subtle.decrypt = ((...args: Parameters<SubtleCrypto["decrypt"]>) => { count.aes++; return plain.decrypt(...args); }) as SubtleCrypto["decrypt"];
  subtle.unwrapKey = ((...args: Parameters<SubtleCrypto["unwrapKey"]>) => { count.rsa++; return plain.unwrapKey(...args); }) as SubtleCrypto["unwrapKey"];
  const counted = async <T>(work: () => Promise<T>) => {
    count.aes = 0; count.rsa = 0;
    const result = await work();
    return { result, aes: count.aes, rsa: count.rsa };
  };
  try {
    const { users, userEncryptionKeys, timelineEntries } = await import("../src/db/schema");
    const { eq } = await import("drizzle-orm");
    const cryptography = await import("../src/lib/crypto/encryption");
    const pins = await import("../src/lib/crypto/pin-session");
    const timeline = await import("../src/lib/db/queries/timeline");
    const collection = await import("../src/lib/db/queries/timeline-collection");
    const { agentTimelineRead } = await import("../src/lib/agents/timeline-read");
    const route = await import("../src/app/api/agent-timeline/[action]/route");
    const seal = await import("../../shared/agent-timeline-seal");

    await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await ensureSchema();

    const signer = await generateKeyPair("RS256");
    const keys: JWTVerifyGetKey = async () => signer.publicKey;
    requests.setTimelineRequestKeys(async () => ({ issuer: ISSUER, keys }));

    /** A person with a PIN, as createPIN stores it. */
    const person = async (username: string, pin: string) => {
      const identity = randomUUID();
      const [row] = await db.insert(users).values({ username, identityId: identity }).returning();
      const salt = cryptography.generateSalt();
      const key = await cryptography.deriveKey(pin, salt);
      const pair = await cryptography.generateKeyPair();
      await db.insert(userEncryptionKeys).values({
        userId: row.id, salt: cryptography.uint8ToBase64(salt), keyHash: await cryptography.hashKey(key), iterations: 600000,
        publicKey: await cryptography.exportPublicKey(pair.publicKey), ...await cryptography.encryptPrivateKey(pair.privateKey, key),
      });
      const state = await collection.setTimelineCollection(row.id, { enabled: true, expected_revision: null, request_id: randomUUID() });
      return { id: row.id, identity, key, publicKey: pair.publicKey, privateKey: pair.privateKey, revision: state.revision! };
    };
    /** YouEye ID asks the dashboard to wrap the key for an agent, as the consent page and Settings do. */
    const allow = async (identity: string, pin: string) => {
      const agent = seal.newSealKey();
      const body = JSON.stringify({ identity, pin, keys: [{ id: agent.id, publicKey: agent.publicKey }] });
      const token = await new SignJWT({ bh: createHash("sha256").update(body).digest("base64url"), act: "wrap" })
        .setProtectedHeader({ alg: "RS256", typ: "youeye-agent-timeline+jwt" }).setIssuer(ISSUER)
        .setAudience("youeye-ui-agent-timeline").setSubject(identity).setIssuedAt().setExpirationTime("1m").setJti(randomUUID()).sign(signer.privateKey);
      const response = await route.POST(new NextRequest("http://youeye-ui.example.test:3000/api/agent-timeline/wrap", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
      }), { params: Promise.resolve({ action: "wrap" }) });
      const answer = await response.json() as { status: string; wraps: Record<string, string> };
      assert.equal(answer.status, "ok");
      return { keyId: agent.id, privateKey: agent.privateKey, wrapped: answer.wraps[agent.id] };
    };
    const indexed = async (userId: string) => (await sql`SELECT encrypted_index, nonce FROM timeline_index WHERE user_id = ${userId}`)[0] as { encrypted_index: string; nonce: string } | undefined;

    await t.test("after the PIN for an agent, a read of one entry among many opens a few", async () => {
      const ann = await person("ann", "correct horse");
      await timeline.createHybridTimelineEntry(ann.id, "history",
        { app_id: "search", entry_type: "search-query", title: "First", timestamp: new Date(Date.now() + 1000).toISOString(), tags: {}, data: {} }, ann.publicKey, ann.revision);
      await sql`INSERT INTO timeline_entries (user_id, collection, encrypted_blob, nonce, encryption_type, wrapped_key)
        SELECT user_id, collection, encrypted_blob, nonce, encryption_type, wrapped_key FROM timeline_entries, generate_series(1, ${MANY - 1})`;
      const access = await allow(ann.identity, "correct horse");
      // At once, while the index is still being made, and twice: nothing is opened twice.
      const early = await counted(() => Promise.all([1, 2].map(() => agentTimelineRead(ann.identity, "entries", { access, filters: { limit: 1 } }))));
      for (const answer of early.result) {
        assert.equal(answer.status, 200);
        assert.equal(answer.body.total, MANY);
        assert.equal((answer.body.entries as unknown[]).length, 1);
      }
      assert.ok(early.rsa <= MANY + 10, `${early.rsa} opened while the index was made`);
      // Then every read: the page only.
      for (const [filters, most] of [[{ limit: 1 }, 1], [{ limit: 50, app: "search" }, 50], [{ limit: 5, sort: "asc", offset: 700, type: "search-query", from: "2020-01-01" }, 5], [{ app: "other" }, 0]] as const) {
        const later = await counted(() => agentTimelineRead(ann.identity, "entries", { access, filters }));
        assert.equal(later.result.status, 200);
        assert.equal(later.result.body.total, "app" in filters && filters.app === "other" ? 0 : MANY);
        assert.equal(later.rsa, most, JSON.stringify(filters));
        // The page, the index and the person's private key.
        assert.ok(later.aes <= most + 2, `${later.aes} for ${JSON.stringify(filters)}`);
      }
    });

    /** What a read answered before there was an index: every entry opened (once for all the cases), then filtered, sorted and cut. */
    const texts = new Map<string, string | null>();
    const open = async (row: Record<string, string>, key: CryptoKey, privateKey: CryptoKey) => {
      if (!texts.has(row.encrypted_blob)) {
        texts.set(row.encrypted_blob, await (row.encryption_type === "hybrid"
          ? cryptography.hybridDecrypt(row.encrypted_blob, row.nonce, row.wrapped_key, privateKey)
          : cryptography.decrypt(row.encrypted_blob, row.nonce, key)).catch(() => null));
      }
      return texts.get(row.encrypted_blob);
    };
    let bobsPrivateKey: CryptoKey;
    const openAll = async (userId: string, key: CryptoKey, options: Options) => {
      const { collection: part, limit = 50, offset = 0, app, entryType, tag, from, to, sort = "desc", privateKey } = options;
      const rows = (await sql.unsafe(`SELECT * FROM timeline_entries WHERE user_id = '${userId}' ORDER BY created_at ${sort}`)) as unknown as Record<string, string>[];
      let entries: { id: string; entry: TimelineEntryData }[] = [];
      for (const row of rows) {
        if (part && row.collection !== part) continue;
        if (row.encryption_type === "hybrid" && !privateKey) continue;
        const text = await open(row, key, bobsPrivateKey);
        if (text) entries.push({ id: row.id, entry: JSON.parse(text) });
      }
      if (app) entries = entries.filter((e) => e.entry.app_id === app);
      if (entryType) entries = entries.filter((e) => e.entry.entry_type === entryType);
      if (tag) {
        const [name, value] = tag.split(":");
        entries = entries.filter((e) => (value === undefined ? e.entry.tags[name] !== undefined : String(e.entry.tags[name]) === value));
      }
      if (from) entries = entries.filter((e) => new Date(e.entry.timestamp) >= new Date(from));
      if (to) entries = entries.filter((e) => new Date(e.entry.timestamp) <= new Date(to));
      const at = (e: { entry: TimelineEntryData }) => new Date(e.entry.timestamp).getTime();
      entries.sort((a, b) => (sort === "asc" ? at(a) - at(b) : at(b) - at(a)));
      return { total: entries.length, entries: entries.slice(offset, offset + limit) };
    };

    await t.test("every filter, order and page answers what opening every entry does, with and without an index", async () => {
      const bob = await person("bob", "correct horse");
      bobsPrivateKey = bob.privateKey;
      let seed = 7;
      const pick = <T,>(from: T[]) => { seed = (seed * 1103515245 + 12345) % 2147483648; return from[(seed >>> 16) % from.length]; };
      const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
      const add = async (entry: Record<string, unknown>, n: number, damaged = false) => {
        const part = pick(["history", "history", "future", "imported"]);
        const hybrid = pick([true, false]);
        const text = JSON.stringify(entry);
        const sealed = hybrid ? await cryptography.hybridEncrypt(text, bob.publicKey) : await cryptography.encrypt(text, bob.key);
        const [row] = await db.insert(timelineEntries).values({
          userId: bob.id, collection: part, encryptedBlob: damaged ? `AAAA${sealed.ciphertext.slice(4)}` : sealed.ciphertext, nonce: sealed.nonce,
          // The order they were added in is not the order of their own times.
          encryptionType: hybrid ? "hybrid" : "pin", wrappedKey: "wrappedKey" in sealed ? String(sealed.wrappedKey) : null, createdAt: new Date(Date.UTC(2026, 5, 1, 0, 0, n)),
        }).returning();
        return row.id;
      };
      for (let n = 0; n < 150; n++) {
        const when = pick<unknown>([day(n % 40), day(n % 40), day(200 - n), day(90), day(n % 7), "2026-02-10", "2026-02-10T12:00:00+05:00", "not a time", 2026, null, undefined]);
        await add({ app_id: pick<unknown>(["jellyfin", "jellyfin", "notes", "notes", "calendar", "calendar", n % 5 ? "photos" : "x".repeat(1200), n % 5 ? "music" : 5]), entry_type: pick<unknown>(["film", "film", "note", "note", n % 5 ? "event" : null]), title: `Entry ${n}`,
          timestamp: when, tags: pick<Record<string, unknown>>([{}, { mood: "good" }, { mood: 3, place: "home" }]), data: { n } }, n, n % 29 === 0);
      }
      const cases: Options[] = [];
      for (const sort of ["desc", "asc"] as const) {
        for (const part of [undefined, "history", "future", "imported", "none"]) cases.push({ sort, collection: part });
        for (const app of ["jellyfin", "notes", "x".repeat(1200), "gone"]) cases.push({ sort, app }, { sort, app, entryType: "film", limit: 7, offset: 3 });
        cases.push({ sort, from: "2026-01-10" }, { sort, to: "2026-02-10" }, { sort, from: "2026-01-05T00:00:00Z", to: "2026-03-01", collection: "history" }, { sort, from: "nonsense" },
          { sort, tag: "mood" }, { sort, tag: "mood:3" }, { sort, tag: "place:home", app: "notes", limit: 2 }, { sort, entryType: "note" },
          { sort, limit: 1 }, { sort, limit: 3, offset: 100 }, { sort, limit: 1000 }, { sort, offset: 1000 }, { sort, limit: 0 }, { sort, limit: Number.NaN }, { sort, limit: 5, offset: -5 });
      }
      const compare = async (name: string) => {
        for (const options of cases) {
          for (const privateKey of [bob.privateKey, undefined]) {
            const got = await timeline.getTimelineEntries(bob.id, bob.key, { ...options, privateKey });
            const want = await openAll(bob.id, bob.key, { ...options, privateKey });
            const label = `${name}: ${JSON.stringify(options).slice(0, 200)}${privateKey ? "" : " without the private key"}`;
            assert.equal(got.total, want.total, label);
            assert.deepEqual(got.entries.map((e: DecryptedTimelineEntry) => ({ id: e.id, entry: e.entry })), want.entries, label);
          }
        }
      };
      assert.equal(await indexed(bob.id), undefined);
      await compare("first");
      assert.ok(await indexed(bob.id));
      // New, changed, deleted and damaged entries, with the index there.
      const rows = await db.select().from(timelineEntries).where(eq(timelineEntries.userId, bob.id));
      await add({ app_id: "notes", entry_type: "note", title: "New", timestamp: day(500), tags: {}, data: {} }, 1000);
      assert.equal(await timeline.deleteTimelineEntry(rows[1].id, bob.id), true);
      const changed = await cryptography.encrypt(JSON.stringify({ app_id: "jellyfin", entry_type: "film", title: "Changed", timestamp: day(501), tags: {}, data: {} }), bob.key);
      await db.update(timelineEntries).set({ encryptedBlob: changed.ciphertext, nonce: changed.nonce, encryptionType: "pin", wrappedKey: null }).where(eq(timelineEntries.id, rows[2].id));
      // Damaged where it lies, its nonce unchanged: the page is filled with the next one.
      const newest = (await timeline.getTimelineEntries(bob.id, bob.key, { privateKey: bob.privateKey, limit: 3, app: "notes" })).entries;
      assert.equal(newest.length, 3);
      await db.update(timelineEntries).set({ encryptedBlob: "AAAA" }).where(eq(timelineEntries.id, newest[1].id));
      const after = await timeline.getTimelineEntries(bob.id, bob.key, { privateKey: bob.privateKey, limit: 3, app: "notes" });
      assert.equal(after.entries.length, 3);
      assert.deepEqual([after.entries[0].id, after.entries[1].id], [newest[0].id, newest[2].id]);
      await db.delete(timelineEntries).where(eq(timelineEntries.id, newest[1].id));
      await compare("after changes");
    });

    await t.test("the index says nothing without the PIN's key, forgets deleted entries, and follows a new PIN", async () => {
      const eve = await person("eve", "correct horse");
      const add = (n: number) => timeline.createHybridTimelineEntry(eve.id, "history",
        { app_id: "jellyfin", entry_type: "movie-viewed", title: `Film ${n}`, timestamp: new Date(Date.now() + 60_000 * (n + 1)).toISOString(), tags: {}, data: {} }, eve.publicKey, eve.revision);
      const ids: string[] = [];
      for (let n = 0; n < 60; n++) ids.push(await add(n));
      const read = (key = eve.key) => timeline.getTimelineEntries(eve.id, key, { privateKey: eve.privateKey, limit: 2 });
      await read();
      const row = (await indexed(eve.id))!;
      assert.doesNotMatch(row.encrypted_index + Buffer.from(row.encrypted_index, "base64").toString("latin1"), /jellyfin|movie-viewed/);
      const lines = JSON.parse(await cryptography.decrypt(row.encrypted_index, row.nonce, eve.key)) as Record<string, unknown>;
      assert.equal(Object.keys(lines).length, 60);
      await timeline.deleteTimelineEntry(ids[5], eve.id);
      await read();
      const pruned = (await indexed(eve.id))!;
      assert.equal(ids[5] in (JSON.parse(await cryptography.decrypt(pruned.encrypted_index, pruned.nonce, eve.key)) as object), false);

      // A new PIN: the old key opens nothing of the index, and the entries need not be opened again.
      assert.equal(await pins.changePIN(eve.id, "correct horse", "battery staple"), true);
      const rekeyed = (await indexed(eve.id))!;
      await assert.rejects(cryptography.decrypt(rekeyed.encrypted_index, rekeyed.nonce, eve.key));
      const unlocked = await pins.timelineKeyForPIN(eve.id, "battery staple");
      assert.equal(unlocked.status, "ok");
      if (unlocked.status !== "ok") return;
      const again = await counted(() => read(unlocked.key));
      assert.equal(again.result.total, 59);
      assert.equal(again.rsa, 2);
      // A read with the old key that ends after the change writes nothing.
      const before = await indexed(eve.id);
      await read(eve.key);
      assert.deepEqual(await indexed(eve.id), before);
      // An index that does not open (damaged, or a PIN changed by an older dashboard) is made again.
      await sql`UPDATE timeline_index SET encrypted_index = 'AAAA' WHERE user_id = ${eve.id}`;
      assert.equal((await read(unlocked.key)).total, 59);
      assert.equal((await counted(() => read(unlocked.key))).rsa, 2);
      // It goes with the person.
      await db.delete(users).where(eq(users.id, eve.id));
      assert.equal(await indexed(eve.id), undefined);
    });
    await t.test("a future entry that is edited reads back, whoever added it", async () => {
      const ida = await person("ida", "correct horse");
      const entry = (title: string) => ({ app_id: "calendar", entry_type: "event", title, timestamp: new Date(Date.now() + 86_400_000).toISOString(), tags: { place: "home" }, data: { seats: 2 } });
      // An app's entry is encrypted with the person's public key; one written with their PIN, with its key.
      const ids = {
        app: await timeline.createHybridTimelineEntry(ida.id, "future", entry("Dinner"), ida.publicKey, ida.revision),
        pin: await timeline.createTimelineEntry(ida.id, "future", entry("Lunch"), ida.key, ida.revision),
      };
      const list = (privateKey?: CryptoKey) => timeline.getTimelineEntries(ida.id, ida.key, { collection: "future", privateKey });
      assert.equal((await list(ida.privateKey)).total, 2);
      for (const [by, id] of Object.entries(ids)) {
        assert.equal(await timeline.updateTimelineEntry(id, ida.id, { title: `Changed ${by}`, tags: { mood: "good" } }, ida.key, ida.privateKey, ida.revision), true, by);
        const alone = await timeline.getTimelineEntry(id, ida.id, ida.key, ida.privateKey);
        assert.deepEqual([alone?.entry.title, alone?.entry.tags, alone?.entry.data], [`Changed ${by}`, { place: "home", mood: "good" }, { seats: 2 }], by);
        const [row] = await db.select().from(timelineEntries).where(eq(timelineEntries.id, id));
        assert.deepEqual([row.encryptionType, row.wrappedKey, row.collection], ["pin", null, "future"], by);
      }
      // In the list, with the index made before the edit, and a second time.
      for (let read = 0; read < 2; read++) {
        const all = await list(ida.privateKey);
        assert.deepEqual(all.entries.map((e: DecryptedTimelineEntry) => e.entry.title).sort(), ["Changed app", "Changed pin"]);
        assert.equal(all.total, 2);
      }
      assert.equal((await timeline.getTimelineEntries(ida.id, ida.key, { tag: "mood:good", privateKey: ida.privateKey })).total, 2);
      // Edited once more, and after a new PIN.
      assert.equal(await timeline.updateTimelineEntry(ids.app, ida.id, { title: "Again" }, ida.key, ida.privateKey, ida.revision), true);
      assert.equal(await pins.changePIN(ida.id, "correct horse", "battery staple"), true);
      const unlocked = await pins.timelineKeyForPIN(ida.id, "battery staple");
      assert.equal(unlocked.status, "ok");
      if (unlocked.status === "ok") assert.equal((await timeline.getTimelineEntry(ids.app, ida.id, unlocked.key))?.entry.title, "Again");
    });
    await t.test("an app's entry an older dashboard edited reads back, and goes along with a new PIN", async () => {
      const ola = await person("ola", "correct horse");
      const entry = (title: string) => ({ app_id: "calendar", entry_type: "event", title, timestamp: new Date(Date.now() + 86_400_000).toISOString(), tags: {}, data: {} });
      const add = (title: string) => timeline.createHybridTimelineEntry(ola.id, "future", entry(title), ola.publicKey, ola.revision);
      const [edited, plain] = [await add("Dinner"), await add("Lunch")];
      // As that dashboard left it: the text under the PIN's key, the row unchanged otherwise.
      const { ciphertext, nonce } = await cryptography.encrypt(JSON.stringify(entry("Dinner at eight")), ola.key);
      await db.update(timelineEntries).set({ encryptedBlob: ciphertext, nonce }).where(eq(timelineEntries.id, edited));
      const titles = async (key: CryptoKey, privateKey: CryptoKey) => (await timeline.getTimelineEntries(ola.id, key, { collection: "future", privateKey }))
        .entries.map((e: DecryptedTimelineEntry) => e.entry.title).sort();
      assert.deepEqual(await titles(ola.key, ola.privateKey), ["Dinner at eight", "Lunch"]);
      assert.equal(await pins.changePIN(ola.id, "correct horse", "battery staple"), true);
      const unlocked = await pins.timelineKeyForPIN(ola.id, "battery staple");
      assert.equal(unlocked.status, "ok");
      if (unlocked.status !== "ok") return;
      assert.deepEqual(await titles(unlocked.key, ola.privateKey), ["Dinner at eight", "Lunch"]);
      const types = await db.select({ id: timelineEntries.id, type: timelineEntries.encryptionType }).from(timelineEntries).where(eq(timelineEntries.userId, ola.id));
      assert.deepEqual(Object.fromEntries(types.map((row) => [row.id, row.type])), { [edited]: "pin", [plain]: "hybrid" });
    });
  } finally {
    subtle.decrypt = plain.decrypt;
    subtle.unwrapKey = plain.unwrapKey;
    requests.setTimelineRequestKeys(undefined);
    await sql.end();
  }
});
