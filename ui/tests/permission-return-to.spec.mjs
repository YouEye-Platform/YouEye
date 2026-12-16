import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const uiRoot = process.env.UI_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return readFileSync(join(uiRoot, path), 'utf8');
}

test('permission approval carries a safe return_to back to the requesting app', () => {
  const helper = read('src/lib/permissions/approval.ts');
  const route = read('src/app/api/v1/permissions/request/route.ts');
  const page = read('src/app/permissions/approve/page.tsx');
  const form = read('src/app/permissions/approve/permission-approval-form.tsx');

  assert.match(helper, /sanitizePermissionReturnTo/);
  assert.match(helper, /params\.set\("return_to", safeReturnTo\)/);
  assert.match(route, /return_to/);
  assert.match(route, /const safeGrantType/);
  assert.match(route, /buildPermissionApproval\(targetAppId, requested, safeGrantType, request, safeReturnTo, t\)/);
  assert.match(page, /return_to\?: string/);
  // The page checks it too: a link to it can be made by hand, not only by the request route.
  assert.match(page, /returnTo=\{safeActionUrl\(params\.return_to\) \?\? undefined\}/);
  assert.match(form, /window\.location\.assign\(returnTo\)/);
  assert.match(form, /return_to: returnTo/);
});
