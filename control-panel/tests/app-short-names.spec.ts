// Short names (app-network.ts appShortNameLines/appNameDnsConfig): an app's containers reach each other by their
// manifest names and aliases through `cname=` lines in their own bridge's dnsmasq, and nothing else changes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { appNameDnsConfig, appShortNameLines } from '../src/lib/incus/app-network';
import { appFixture, PIN } from './fixtures/app-format';
import { getContainerName } from '../src/lib/market/engine-helpers';

const BASE = 'server=192.0.2.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/\ndhcp-name-match=set:ye-connection,youeye-caddy\ndhcp-option=tag:ye-connection,6\ndhcp-option=tag:ye-connection,121,10.76.0.1/32,0.0.0.0';
const three = [
  { name: 'redis', containerName: 'app-paperless-redis', aliases: ['valkey'] },
  { name: 'db', containerName: 'app-paperless-db' },
  { name: 'main', containerName: 'app-paperless-main', aliases: ['web'] },
];

test('a three-container app: each name and alias, bare and under .youeye, points at its container', () => {
  assert.deepEqual(appShortNameLines(three), [
    'cname=redis,app-paperless-redis', 'cname=redis.youeye,app-paperless-redis.youeye',
    'cname=valkey,app-paperless-redis', 'cname=valkey.youeye,app-paperless-redis.youeye',
    'cname=db,app-paperless-db', 'cname=db.youeye,app-paperless-db.youeye',
    'cname=main,app-paperless-main', 'cname=main.youeye,app-paperless-main.youeye',
    'cname=web,app-paperless-main', 'cname=web.youeye,app-paperless-main.youeye',
  ]);
});

test('a one-container app gets none; id, localhost, box names and names given twice get none', () => {
  assert.deepEqual(appShortNameLines([{ name: 'main', containerName: 'app-notes' }]), []);
  assert.deepEqual(appShortNameLines([]), []);
  const lines = appShortNameLines([
    { name: 'id', containerName: 'app-x-id' },
    { name: 'youeye-postgres', containerName: 'app-x-youeye-postgres', aliases: ['localhost', 'app-y'] },
    { name: 'main', containerName: 'app-x-main', aliases: ['app-x-id', 'main'] },
  ]);
  assert.deepEqual(lines, ['cname=main,app-x-main', 'cname=main.youeye,app-x-main.youeye']);
});

test('the lines come from a compiled manifest as the install names its containers', () => {
  const manifest = appFixture({ sidecars: [{ name: 'redis', image: `docker.io/valkey/valkey${PIN}` }] });
  const containers = manifest.containers.map((spec) => ({
    name: spec.name, containerName: getContainerName('demo', spec.name, manifest.containers.length), aliases: spec.aliases,
  }));
  assert.deepEqual(appShortNameLines(containers), [
    'cname=redis,app-demo-redis', 'cname=redis.youeye,app-demo-redis.youeye',
    'cname=main,app-demo-main', 'cname=main.youeye,app-demo-main.youeye',
  ]);
});

test('appNameDnsConfig adds, replaces and removes only cname lines; no change is null', () => {
  const added = appNameDnsConfig(BASE, three);
  assert.ok(added);
  assert.equal(added.split('\n').slice(0, 6).join('\n'), BASE);
  assert.equal(added.split('\n').filter((line) => line.startsWith('cname=')).length, 10);
  assert.equal(appNameDnsConfig(added, three), null);
  // A record without aliases (installed before them): the names only.
  const namesOnly = appNameDnsConfig(added, three.map(({ name, containerName }) => ({ name, containerName })));
  assert.ok(namesOnly);
  assert.equal(namesOnly.split('\n').filter((line) => line.startsWith('cname=')).length, 6);
  assert.ok(!namesOnly.includes('valkey'));
  // Lines another writer appended after the names stay where they are, and the names count as present.
  const later = `${added}\ndhcp-name-match=set:ye-connection,app-other-main`;
  assert.equal(appNameDnsConfig(later, three), null);
  // An app that went down to one container loses its names.
  assert.equal(appNameDnsConfig(added, [{ name: 'main', containerName: 'app-paperless' }]), BASE);
  assert.equal(appNameDnsConfig(BASE, [{ name: 'main', containerName: 'app-paperless' }]), null);
  assert.throws(() => appNameDnsConfig(undefined, three), /forwarding/);
  assert.throws(() => appNameDnsConfig('address=/id.youeye/10.76.0.1', three), /forwarding/);
});
