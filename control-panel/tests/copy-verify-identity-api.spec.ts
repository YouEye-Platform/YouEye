// Run: node --import tsx --test tests/copy-verify-identity-api.spec.ts
// An independent copy's last check (lib/copy/verify.ts) reads YouEye ID's signing keys through its internal API
// (public parts only), never from its tables: the Control Panel's process may not open YouEye ID's database.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const BUNDLE = { fqdn: 'copy.example.test', certificate: { fingerprint: 'fp' } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function loadVerify(identity: { keys: object[] }, uiEnv = "NODE_ENV='production'\nIDENTITY_CLIENT_SECRET='ui-secret'\n"): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, 'src/lib/copy/verify.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: 'src/lib/copy/verify.ts',
  }).outputText;
  process.env.IDENTITY_CLIENT_SECRET = 'cp-secret';
  const dependencies: Record<string, unknown> = {
    // Only YouEye ID's operations: a store function that reads its tables directly is not here.
    '../identity/store': { getClient: async (id: string) => ({ client_secret: id === 'youeye-control' ? 'cp-secret' : 'ui-secret' }) },
    '../identity/tokens': { getOAuthJWKS: async () => identity },
    '../identity/location': { identityInternalOrigin: async () => 'http://youeye-id.test:3001' },
    '../incus/server': { incusDownloadFile: async () => Buffer.from('') },
    // youeye-ui's folder on the host, as Spine writes it, and the container running.
    'node:fs/promises': { readFile: async (path: string) => {
      assert.equal(path, '/var/lib/youeye/core/ui/etc/ui.env');
      return uiEnv;
    } },
    '../incus/snapshot': { containerState: async () => 'Running' },
    '../acme/storage': { tlsStorage: { getCert: async () => ({ certPem: 'c', keyPem: 'k' }) } },
    '../youeye-names/certificate': { validateCertificateMaterial: () => ({ fingerprint: 'fp' }) },
  };
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in dependencies) return dependencies[name];
    return new Proxy({}, { get: (_target, key) => key === '__esModule' ? false : () => {
      throw new Error(`Unexpected use of ${name}.${String(key)}`);
    } });
  }, exports);
  return exports;
}

function publicJwk() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ format: 'jwk' }) as { n: string; e: string };
}

async function withServed<T>(keys: object[], work: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    assert.equal(url, 'http://youeye-id.test:3001/oauth/jwks');
    return Response.json({ keys });
  }) as typeof fetch;
  try { return await work(); } finally { globalThis.fetch = previous; }
}

test('the copy compares what YouEye ID serves with its key from the internal API', async () => {
  const key = publicJwk();
  const verify = loadVerify({ keys: [key] });
  const result = await withServed([key], () => verify.verifyIndependentPlatformServices({ apps: [] }, BUNDLE));
  assert.deepEqual(result, { domain: 'copy.example.test', certificateFingerprint: 'fp' });

  await assert.rejects(withServed([publicJwk()], () => verify.verifyIndependentPlatformServices({ apps: [] }, BUNDLE)),
    /has not loaded its signing authority/);
});

test('a retired key the copy inherited stops it', async () => {
  const key = publicJwk();
  const verify = loadVerify({ keys: [key, publicJwk()] });
  await assert.rejects(withServed([key], () => verify.verifyIndependentPlatformServices({ apps: [] }, BUNDLE)),
    /Inherited signing keys remain/);
});

test('a dashboard whose folder does not hold its client secret stops the copy', async () => {
  const key = publicJwk();
  const verify = loadVerify({ keys: [key] }, "IDENTITY_CLIENT_SECRET='old-secret'\n");
  await assert.rejects(withServed([key], () => verify.verifyIndependentPlatformServices({ apps: [] }, BUNDLE)),
    /Copied UI has not loaded its OAuth authority/);
});
