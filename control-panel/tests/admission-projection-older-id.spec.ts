/**
 * The admission projection beside an older YouEye ID (the two containers are replaced one after the other in a System
 * update): YouEye ID answers that it has no batched read (`admission.getAdmissionSnapshots`), and the round goes one app
 * at a time as before, each sent in full and acknowledged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setIdentityTransport, serveIdentityOperation } from '../src/lib/identity/internal-api';

test('an older YouEye ID without the batched read: every app one by one, in full, as before', async () => {
  const saved = { env: { ...process.env }, fetch: globalThis.fetch };
  delete process.env.IDENTITY_SERVICE;
  delete process.env.IDENTITY_STANDALONE;
  process.env.UI_BRIDGE_TOKEN = 'bridge-fixture';
  const missing = await serveIdentityOperation('admission.notInThisRelease', '{"args":[]}');
  const installationId = randomUUID();
  const owner = randomUUID();
  const policy = { schemaVersion: 1, appId: 'app-a', installationId, ownerId: owner, mode: 'owner', userIds: [],
    groupIds: [], revision: 3, state: 'ready', publicAccess: false, createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z' };
  const now = Date.now();
  const calls: string[] = [];
  setIdentityTransport({
    token: 'a'.repeat(64),
    origin: async () => 'http://youeye-id.test:3001',
    fetch: (async (url: string) => {
      const name = String(url).split('/').at(-1)!;
      calls.push(name);
      switch (name) {
        case 'admission.reconcileAdmissionLogouts': return Response.json({ result: null });
        case 'admission.projectionApps': return Response.json({ result: ['app-a'] });
        case 'admission.reserveProjection': return Response.json({ result: { policy,
          principals: [{ id: owner, active: true, deleted: false, groupIds: [], uiUserId: null }],
          sequence: 7, issuedAt: now, expiresAt: now + 60_000 } });
        case 'admission.acknowledgeProjection': return Response.json({ result: null });
        default: return Response.json(missing.body, { status: missing.status });
      }
    }) as typeof fetch,
  });
  const challenge = randomUUID();
  const sent: Array<{ url: string; sequence?: number }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') return Response.json({ schemaVersion: 1, challenge });
    const body = JSON.parse(String(init.body));
    sent.push({ url: String(url), sequence: body.sequence });
    return Response.json({ challenge, installationId, revision: 3, sequence: body.sequence, mappings: [] });
  }) as typeof fetch;
  try {
    const { reconcileAdmissionProjections } = await import('../src/lib/admission/projection');
    await reconcileAdmissionProjections();
    assert.deepEqual(calls, ['admission.reconcileAdmissionLogouts', 'admission.getAdmissionSnapshots',
      'admission.projectionApps', 'admission.reserveProjection', 'admission.acknowledgeProjection']);
    assert.deepEqual(sent, [{ url: 'http://youeye-ui.youeye:3000/api/ui-bridge/admission', sequence: 7 }]);
  } finally {
    process.env = saved.env;
    globalThis.fetch = saved.fetch;
    setIdentityTransport({ token: null });
  }
});
