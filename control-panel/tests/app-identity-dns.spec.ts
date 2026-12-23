import assert from 'node:assert/strict';
import test from 'node:test';
import { appBoxNamesDnsConfig, appIdentityDnsConfig } from '../src/lib/incus/app-network';
import { getAppInternalIdentityBase } from '../src/lib/identity/issuer';

test('existing app bridges acquire logical ID DNS without disturbing forwarding', () => {
  assert.equal(
    appIdentityDnsConfig('server=10.66.35.14', '10.76.0.1'),
    'server=10.66.35.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/',
  );
  assert.equal(
    appIdentityDnsConfig('server=10.66.35.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/', '10.76.0.1'),
    null,
  );
  assert.equal(
    appIdentityDnsConfig('server=10.66.35.14\naddress=/id.youeye/10.76.0.1', '10.76.0.33'),
    'server=10.66.35.14\naddress=/id.youeye/10.76.0.33\nlocal=/id.youeye/',
  );
  assert.throws(() => appIdentityDnsConfig('server=10.66.35.14\naddress=/id.youeye/10.76.0.1\naddress=/id.youeye/10.76.0.2', '10.76.0.33'), /multiple/);
  assert.equal(appIdentityDnsConfig('server=10.66.35.14\naddress=/id.youeye/10.76.0.1', '10.76.0.1'), 'server=10.66.35.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/');
  assert.throws(() => appIdentityDnsConfig('server=10.66.35.14\nlocal=/id.youeye/\nlocal=/id.youeye/', '10.76.0.1'), /multiple/);
  assert.throws(() => appIdentityDnsConfig(undefined, '10.76.0.1'), /forwarding/);
});

test('stable managed issuer never follows a bridge IP or public domain', () => {
  const client = 'youeye-app-notes';
  assert.equal(getAppInternalIdentityBase(client), 'http://id.youeye:3002');
  assert.equal(getAppInternalIdentityBase('youeye-ui'), null);
});

test('app bridges answer the box\'s own names: an address per name, the identity host whole, every other line kept', () => {
  const base = 'server=10.66.35.14\naddress=/id.youeye/10.76.0.1\nlocal=/id.youeye/\ndhcp-name-match=set:ye-connection,youeye-caddy\ncname=redis,app-notes-redis';
  const box = [{ name: 'box.example.test', ip: '192.0.2.20' }, { name: 'id.box.example.test', ip: '192.0.2.20', local: true }];
  const added = appBoxNamesDnsConfig(base, box);
  // The domain only its address (its MX, TXT and NS still come from Pi-hole); the identity host also local.
  assert.equal(added, `${base}\naddress=/box.example.test/192.0.2.20\naddress=/id.box.example.test/192.0.2.20\nlocal=/id.box.example.test/`);
  assert.ok(!added!.includes('local=/box.example.test/'));
  // Idempotent.
  assert.equal(appBoxNamesDnsConfig(added!, box), null);
  // A rename and a new address each replace the lines; the ID host's and every other line stay, in their order.
  assert.equal(appBoxNamesDnsConfig(added!, [{ name: 'home.example.test', ip: '192.0.2.20' }, { name: 'id.home.example.test', ip: '192.0.2.20', local: true }]),
    `${base}\naddress=/home.example.test/192.0.2.20\naddress=/id.home.example.test/192.0.2.20\nlocal=/id.home.example.test/`);
  assert.equal(appBoxNamesDnsConfig(added!, [{ name: 'box.example.test', ip: '192.0.2.30' }, { name: 'id.box.example.test', ip: '192.0.2.30', local: true }]),
    `${base}\naddress=/box.example.test/192.0.2.30\naddress=/id.box.example.test/192.0.2.30\nlocal=/id.box.example.test/`);
  // The identity host a rename left outside the domain, given twice: once.
  const both = [{ name: 'home.example.test', ip: '192.0.2.20' }, { name: 'id.box.example.test', ip: '192.0.2.20', local: true }, { name: 'home.example.test', ip: '192.0.2.20' }];
  assert.equal(appBoxNamesDnsConfig(added!, both), `${base}\naddress=/home.example.test/192.0.2.20`
    + '\naddress=/id.box.example.test/192.0.2.20\nlocal=/id.box.example.test/');
  // Lines a later writer appended after them stay where they are; a stray local= line of an earlier version goes.
  assert.equal(appBoxNamesDnsConfig(`${added}\ncname=db,app-notes-db`, box), null);
  const earlier = `${base}\naddress=/box.example.test/192.0.2.20\nlocal=/box.example.test/`;
  assert.equal(appBoxNamesDnsConfig(earlier, [box[0]]), `${base}\naddress=/box.example.test/192.0.2.20`);
  // No names (no domain yet, or none in Pi-hole): the lines go, the ID host's stay.
  assert.equal(appBoxNamesDnsConfig(added!, []), base);
  assert.equal(appBoxNamesDnsConfig(base, []), null);
  // A bridge with no forwarding is refused; a name or address that is no DNS name or IPv4 address too.
  assert.throws(() => appBoxNamesDnsConfig(undefined, box), /forwarding/);
  assert.throws(() => appBoxNamesDnsConfig('address=/id.youeye/10.76.0.1', box), /forwarding/);
  for (const bad of [{ name: 'id.youeye', ip: '192.0.2.20' }, { name: 'box.example.test/#', ip: '192.0.2.20' },
    { name: 'box.example.test\nserver=203.0.113.9', ip: '192.0.2.20' }, { name: 'localhost', ip: '192.0.2.20' },
    { name: 'box.example.test', ip: '::1' }, { name: 'box.example.test', ip: '192.0.2.256' }]) {
    assert.throws(() => appBoxNamesDnsConfig(base, [bad]), /Invalid box name/, JSON.stringify(bad));
  }
});
