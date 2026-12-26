/**
 * What the docs and comments say about when the peer roles and the IPv6 gate's networks are read again must match
 * the code: only the Control Panel hears its own network and Caddy changes (YouEye ID does not), and the IPv6 gate's
 * networks are kept for their period unless an install asks again.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
// One line of words: comment line starts (` * `) and line breaks as single spaces.
const read = (path: string) => readFileSync(join(root, path), 'utf8').replace(/\n\s*\*(?!\/)\s?/g, ' ').replace(/\s+/g, ' ');

test('the architecture doc says YouEye ID does not wait for a refresh after the Control Panel\'s changes', () => {
  const doc = read('../docs/architecture.md');
  const at = doc.indexOf('These roles are kept and refreshed behind the requests every minute.');
  assert.ok(at >= 0, 'the peer roles paragraph is there');
  const paragraph = doc.slice(at, at + 1100);
  assert.match(paragraph, /YouEye ID[^.]*(does not|never) hear/, 'YouEye ID is named as not hearing those changes');
  assert.match(paragraph, /kept as Caddy's[^.]*waits for a refresh once the roles are over a minute old/, 'and when it waits');
  assert.doesNotMatch(paragraph, /uses roles up to 5 minutes old without waiting/);
});

test('the IPv6 gate\'s comment does not promise an immediate read after a Control Panel change', () => {
  const source = read('src/lib/incus/nic-ipv6.ts');
  assert.doesNotMatch(source, /A network the Control Panel changes is read again at once/);
  assert.match(source, /NETWORKS_TTL_MS = 10 \* 60_000/);
});
