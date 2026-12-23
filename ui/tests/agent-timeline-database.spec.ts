// Run against an isolated PostgreSQL database whose name starts with agent_timeline_ and ends with _test:
//   AGENT_TIMELINE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/agent_timeline_test node --import tsx --test tests/agent-timeline-database.spec.ts
// The dashboard's side of timeline entries for AI agents (docs/youeye-id.md, "Timeline entries for agents"): YouEye
// ID's signed request (once, for this body, about this person), the PIN checked with a wait after a few wrong ones,
// the timeline key wrapped to the agent's seal key, and the entries read back with it, the PIN's own and the hybrid
// ones, until a new PIN: then the old key opens nothing.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { NextRequest } from "next/server";

const databaseUrl = process.env.AGENT_TIMELINE_TEST_DATABASE_URL;
const ISSUER = "https://id.home.example/application/o/youeye-ui/";

test("agent timeline access on a real database", { skip: !databaseUrl }, async () => {
  if (!databaseUrl || !/^agent_timeline_[a-z0-9_]*test$|^agent_timeline_test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The agent timeline database test needs an isolated database (agent_timeline_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import("../src/db");
  const sql = db.$client;
  const requests = await import("../src/lib/agents/timeline-request");
  try {
    const { users } = await import("../src/db/schema");
    const pins = await import("../src/lib/crypto/pin-session");
    const timeline = await import("../src/lib/db/queries/timeline");
    const collection = await import("../src/lib/db/queries/timeline-collection");
    const { agentTimelineRead } = await import("../src/lib/agents/timeline-read");
    const route = await import("../src/app/api/agent-timeline/[action]/route");
    const seal = await import("../../shared/agent-timeline-seal");

    await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await ensureSchema();
    const ann = randomUUID();
    const bob = randomUUID();
    const [annRow] = await db.insert(users).values({ username: "ann", identityId: ann }).returning();
    await db.insert(users).values({ username: "bob", identityId: bob }).returning();

    // YouEye ID's signing key, as the dashboard would find it through discovery.
    const signer = await generateKeyPair("RS256");
    const other = await generateKeyPair("RS256");
    const keys: JWTVerifyGetKey = async () => signer.publicKey;
    requests.setTimelineRequestKeys(async () => ({ issuer: ISSUER, keys }));
    const sign = (sub: string, body: string, change: { key?: CryptoKey; aud?: string; typ?: string; iss?: string; jti?: string; act?: string } = {}, action = "status") =>
      new SignJWT({ bh: createHash("sha256").update(body).digest("base64url"), act: change.act ?? action })
        .setProtectedHeader({ alg: "RS256", typ: change.typ ?? "youeye-agent-timeline+jwt" })
        .setIssuer(change.iss ?? ISSUER).setAudience(change.aud ?? "youeye-ui-agent-timeline").setSubject(sub)
        .setIssuedAt().setExpirationTime("1m").setJti(change.jti ?? randomUUID()).sign(change.key ?? signer.privateKey);
    const ask = async (action: string, payload: Record<string, unknown>, options: { sub?: string; token?: string; body?: string } = {}) => {
      const body = options.body ?? JSON.stringify(payload);
      const token = options.token ?? await sign(options.sub ?? String(payload.identity), body, {}, action);
      const response = await route.POST(new NextRequest(`http://youeye-ui.example.test:3000/api/agent-timeline/${action}`, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body,
      }), { params: Promise.resolve({ action }) });
      return { status: response.status, json: await response.json() as Record<string, unknown> };
    };

    // Only a request YouEye ID signed, for this body, about the person it names, once.
    const status = { identity: ann };
    assert.equal((await ask("status", status, { token: "not.a.token-at-all-really" })).status, 401);
    assert.equal((await ask("status", status, { token: await sign(ann, JSON.stringify(status), { key: other.privateKey }) })).status, 401);
    assert.equal((await ask("status", status, { token: await sign(ann, JSON.stringify(status), { aud: "youeye-ui" }) })).status, 401);
    assert.equal((await ask("status", status, { token: await sign(ann, JSON.stringify(status), { typ: "JWT" }) })).status, 401);
    assert.equal((await ask("status", status, { token: await sign(ann, JSON.stringify(status), { iss: "https://evil.example/" }) })).status, 401);
    assert.equal((await ask("status", status, { token: await sign(ann, JSON.stringify({ identity: bob })) })).status, 401, "another body");
    assert.equal((await ask("status", status, { sub: bob })).status, 400, "another person");
    const once = await sign(ann, JSON.stringify(status));
    assert.equal((await ask("status", status, { token: once })).status, 200);
    assert.equal((await ask("status", status, { token: once })).status, 401, "used once");
    assert.equal((await ask("other", status)).status, 404);

    // No PIN yet.
    assert.deepEqual((await ask("status", status)).json, { pinSet: false, epoch: null });
    const agentSeal = seal.newSealKey();
    const sealKeys = [{ id: agentSeal.id, publicKey: agentSeal.publicKey }];
    assert.deepEqual((await ask("wrap", { identity: ann, pin: "correct horse", keys: sealKeys })).json, { status: "no-pin" });

    // A PIN, two entries: one under the PIN's key, one hybrid (as apps add them while the person is away).
    const pin = "correct horse";
    // As createPIN stores it (createPIN itself also starts a PIN session, which sets a cookie: a request's only).
    const crypto = await import("../src/lib/crypto/encryption");
    const { userEncryptionKeys } = await import("../src/db/schema");
    const salt = crypto.generateSalt();
    const derived = await crypto.deriveKey(pin, salt);
    const pair = await crypto.generateKeyPair();
    const sealed = await crypto.encryptPrivateKey(pair.privateKey, derived);
    await db.insert(userEncryptionKeys).values({
      userId: annRow.id, salt: crypto.uint8ToBase64(salt), keyHash: await crypto.hashKey(derived), iterations: 600000,
      publicKey: await crypto.exportPublicKey(pair.publicKey), ...sealed,
    });
    const unlocked = await pins.timelineKeyForPIN(annRow.id, pin);
    assert.equal(unlocked.status, "ok");
    if (unlocked.status !== "ok") return;
    const state = await collection.setTimelineCollection(annRow.id, { enabled: true, expected_revision: null, request_id: randomUUID() });
    const revision = state.revision!;
    const soon = () => new Date(Date.now() + 1000).toISOString();
    const first = await timeline.createTimelineEntry(annRow.id, "history",
      { app_id: "jellyfin", entry_type: "movie-viewed", title: "A film", timestamp: soon(), tags: {}, data: { long: "x".repeat(3000) } }, unlocked.key, revision);
    const publicKey = await pins.getPublicKey(annRow.id);
    assert.ok(publicKey);
    const second = await timeline.createHybridTimelineEntry(annRow.id, "future",
      { app_id: "calendar", entry_type: "event", title: "Dentist", timestamp: soon(), tags: {}, data: {} }, publicKey, revision);

    const epoch = seal.timelinePinEpoch(unlocked.salt);
    assert.deepEqual((await ask("status", status)).json, { pinSet: true, epoch });

    // Bad requests: not a seal key, a key id that is not its key's.
    assert.equal((await ask("wrap", { identity: ann, pin, keys: [{ id: "x", publicKey: agentSeal.publicKey }] })).status, 400);
    assert.equal((await ask("wrap", { identity: ann, pin, keys: [] })).status, 400);

    // The PIN wraps the key to the agent's seal key; it opens the timeline key, for Ann only.
    // Right PINs are not counted against the wrong-PIN limit.
    for (let n = 0; n < 5; n++) assert.equal((await ask("wrap", { identity: ann, pin, keys: sealKeys })).json.status, "ok");
    const wrapped = await ask("wrap", { identity: ann, pin, keys: sealKeys });
    assert.equal(wrapped.json.status, "ok");
    assert.equal(wrapped.json.epoch, epoch);
    const wrap = (wrapped.json.wraps as Record<string, string>)[agentSeal.id];
    const access = { keyId: agentSeal.id, privateKey: agentSeal.privateKey, wrapped: wrap };

    const read = await agentTimelineRead(ann, "entries", { access });
    assert.equal(read.status, 200);
    assert.equal(read.body.total, 2);
    const entries = read.body.entries as Record<string, unknown>[];
    assert.deepEqual(entries.map((entry) => entry.title).sort(), ["A film", "Dentist"]);
    const film = entries.find((entry) => entry.id === first)!;
    assert.equal(film.part, "history");
    assert.equal(film.app, "jellyfin");
    assert.equal(((film.data as { long: string }).long).length, 2001, "long text is cut");
    assert.match(String(film.added), /^\d{4}-/);
    const parted = await agentTimelineRead(ann, "entries", { access, filters: { part: "future", limit: 500 } });
    assert.deepEqual((parted.body.entries as { id: string }[]).map((entry) => entry.id), [second]);
    assert.equal(parted.body.limit, 50);
    const one = await agentTimelineRead(ann, "entry", { access, id: second });
    assert.equal((one.body.entry as { title: string }).title, "Dentist");
    assert.equal((await agentTimelineRead(ann, "entry", { access, id: randomUUID() })).status, 404);
    assert.equal((await agentTimelineRead(ann, "entry", { access, id: "../x" })).status, 400);
    // Not Bob's; not with another seal key; not with nothing.
    assert.equal((await agentTimelineRead(bob, "entries", { access })).status, 409);
    const stranger = seal.newSealKey();
    assert.equal((await agentTimelineRead(ann, "entries", { access: { ...access, privateKey: stranger.privateKey } })).status, 409);
    assert.equal((await agentTimelineRead(ann, "entries", {})).status, 409);

    // Filters it cannot use are refused, never dropped (a read of everything instead).
    for (const filters of [{ from: "yesterday" }, { to: "2026-03-01T18:00:00,5Z" }, { part: "past" }, { sort: "newest" }, { app: "x".repeat(101) }, { type: 7 }, { limit: "5" }, { offset: 1.5 }]) {
      assert.equal((await agentTimelineRead(ann, "entries", { access, filters })).status, 400, JSON.stringify(filters));
    }
    assert.equal((await agentTimelineRead(ann, "entries", { access, filters: { from: "2026-01-01T00:00:00Z", to: "2099-01-01" } })).status, 200);
    // An app's import_source that is not a text does not break the read.
    const odd = await timeline.createTimelineEntry(annRow.id, "imported",
      { app_id: "notes", entry_type: "note", title: "Odd", timestamp: soon(), tags: {}, data: {}, import_source: { name: "x" } } as never, unlocked.key, revision);
    const oddEntry = (await agentTimelineRead(ann, "entry", { access, id: odd })).body.entry as Record<string, unknown>;
    assert.equal(oddEntry.title, "Odd");
    assert.equal("importedFrom" in oddEntry, false);

    // Wrong PINs: a few, then a wait, even with the right one; sent all at once, no more than the few are tried.
    const tries = await Promise.all(Array.from({ length: 9 }, (_, n) => ask("wrap", { identity: ann, pin: `wrong pin ${n}`, keys: sealKeys })));
    assert.equal(tries.filter((t) => t.json.status === "wrong-pin").length, 5, JSON.stringify(tries.map((t) => t.json)));
    assert.equal(tries.filter((t) => t.json.status === "wait").length, 4);
    assert.deepEqual((await ask("wrap", { identity: ann, pin, keys: sealKeys })).json, { status: "wait" });
    assert.deepEqual((await ask("wrap", { identity: bob, pin: "anything at all", keys: sealKeys })).json, { status: "no-pin" }, "per person");

    // A new PIN: the agent's old key opens nothing, and the epoch changes.
    assert.equal(await pins.changePIN(annRow.id, pin, "battery staple"), true);
    assert.equal((await agentTimelineRead(ann, "entries", { access })).status, 409);
    assert.notEqual((await ask("status", status)).json.epoch, epoch);
  } finally {
    requests.setTimelineRequestKeys(undefined);
    await sql.end();
  }
});
