import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { secretEquals } from '../../shared/secret-equals';

test('secretEquals matches only the same non-empty secret, and fails closed', () => {
  assert.equal(secretEquals('s3cret-value', 's3cret-value'), true);
  assert.equal(secretEquals('s3cret-valuf', 's3cret-value'), false, 'one character off');
  assert.equal(secretEquals('s3cret', 's3cret-value'), false, 'a prefix');
  assert.equal(secretEquals('s3cret-value-and-more', 's3cret-value'), false, 'longer');
  assert.equal(secretEquals('S3CRET-VALUE', 's3cret-value'), false, 'case matters');
  assert.equal(secretEquals('', ''), false, 'an empty stored secret never matches');
  assert.equal(secretEquals('anything', ''), false);
  assert.equal(secretEquals('anything', null), false, 'no stored secret');
  assert.equal(secretEquals('anything', undefined), false);
  assert.equal(secretEquals(null, 's3cret-value'), false, 'no header');
  assert.equal(secretEquals('', 's3cret-value'), false);
  assert.equal(secretEquals('ünïcödé-tøken', 'ünïcödé-tøken'), true);
});

const root = join(process.env.CONTROL_PANEL_ROOT ?? process.cwd(), '..');
const source = (path: string) => readFileSync(join(root, path), 'utf8');
function routes(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(root, path)).isDirectory()) return routes(path);
    return name === 'route.ts' ? [path] : [];
  });
}

test('the deploy secret and the UI bridge token are compared with secretEquals only', () => {
  for (const file of [
    'control-panel/src/app/api/deploy/infrastructure/route.ts',
    'control-panel/src/app/api/deploy/infrastructure/reconcile/route.ts',
    'control-panel/src/app/api/deploy/infrastructure/jobs/[id]/route.ts',
    'control-panel/src/app/api/host-ip/migrate/route.ts',
  ]) {
    const text = source(file);
    assert.match(text, /secretEquals\(secret, expectedSecret\)/, file);
    assert.doesNotMatch(text, /(secret|Secret) *(===|!==)/, file);
  }
  const bridge = routes('ui/src/app/api/ui-bridge');
  assert.ok(bridge.length >= 16, `${bridge.length} bridge routes`); // embed-status is gone
  for (const file of bridge) {
    const text = source(file);
    assert.match(text, /verifyBridgeToken\(request\)|authorizeCredentialBridge\(request, getBridgeToken\(\)\)/, relative(root, join(root, file)));
    assert.doesNotMatch(text, /(provided|supplied|token|expected) *(===|!==) *(expected|provided|token)\b/, file);
    assert.doesNotMatch(text, /readFileSync\(/, `${file}: the token is read once, by bridge-client`);
  }
  assert.match(source('ui/src/lib/admin/bridge-client.ts'), /secretEquals\(request\.headers\.get\("x-ui-bridge-token"\), getBridgeToken\(\)\)/);
  assert.match(source('ui/src/lib/auth/app-credential-readiness.ts'), /return secretEquals\(provided, expected\);/);
});
