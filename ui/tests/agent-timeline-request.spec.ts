// YouEye ID's requests about a person's timeline key (lib/agents/timeline-request.ts): only one YouEye ID signed, of
// its type and audience, for this very body and action, and each only once.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import { setTimelineRequestKeys, verifyTimelineRequest } from "../src/lib/agents/timeline-request";

const ISSUER = "https://id.home.example/application/o/youeye-ui/";

test("a timeline request holds only when YouEye ID signed it for this body and action, once", async () => {
  const signer = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  setTimelineRequestKeys(async () => ({ issuer: ISSUER, keys: async () => signer.publicKey }));
  try {
    const person = randomUUID();
    const body = JSON.stringify({ identity: person });
    const sign = (change: { key?: CryptoKey; aud?: string; typ?: string; iss?: string; bh?: string; exp?: string; act?: string } = {}) =>
      new SignJWT({ bh: change.bh ?? createHash("sha256").update(body).digest("base64url"), act: change.act ?? "status" })
        .setProtectedHeader({ alg: "RS256", typ: change.typ ?? "youeye-agent-timeline+jwt" })
        .setIssuer(change.iss ?? ISSUER).setAudience(change.aud ?? "youeye-ui-agent-timeline").setSubject(person)
        .setIssuedAt().setExpirationTime(change.exp ?? "1m").setJti(randomUUID()).sign(change.key ?? signer.privateKey);

    const good = await sign();
    assert.equal(await verifyTimelineRequest(`Bearer ${good}`, body, "status"), person);
    assert.equal(await verifyTimelineRequest(`Bearer ${good}`, body, "status"), null, "used once");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign()}`, `${body} `, "status"), null, "another body");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign()}`, body, "wrap"), null, "another action");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ act: "wrap" })}`, body, "wrap"), person, "its own action");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ key: other.privateKey })}`, body, "status"), null, "another key");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ aud: "youeye-ui" })}`, body, "status"), null, "the sign-in's audience");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ typ: "JWT" })}`, body, "status"), null, "an ID token's type");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ iss: "https://evil.example/" })}`, body, "status"), null, "another issuer");
    assert.equal(await verifyTimelineRequest(`Bearer ${await sign({ exp: "-1m" })}`, body, "status"), null, "expired");
    assert.equal(await verifyTimelineRequest(await sign(), body, "status"), null, "not a Bearer");
    assert.equal(await verifyTimelineRequest(null, body, "status"), null);
  } finally {
    setTimelineRequestKeys(undefined);
  }
});
