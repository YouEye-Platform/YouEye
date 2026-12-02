import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { blockedAddress, checkedAddress, pinnedLookup } from '../../shared/public-address';
import { resolvePublicTarget } from '../src/lib/internet/public-target';

test('the internet proxy refuses every private, mapped, CGNAT and reserved range', () => {
  const blocked = [
    '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.10.40', '127.0.0.1', '127.8.8.8', '0.0.0.0',
    '169.254.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.254', '100.100.100.200', '192.0.0.8', '192.0.2.10',
    '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.251', '239.255.255.250', '240.0.0.1', '255.255.255.255',
    '::1', '::', '::ffff:10.0.0.5', '::ffff:127.0.0.1', '::ffff:a00:5', '::ffff:7f00:1', '::ffff:192.168.1.1',
    '::10.0.0.5', '64:ff9b::10.0.0.5', '64:ff9b::a00:5', 'fc00::1', 'fd12:3456::1', 'fd00:ec2::254', 'fe80::1',
    'fec0::1', 'ff02::1', '2001:db8::1', '2002:a00:5::1', '100::1',
  ];
  for (const address of blocked) assert.notEqual(blockedAddress(address), null, address);
  for (const address of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.32.0.1',
    '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:93.184.216.34']) {
    assert.equal(blockedAddress(address), null, address);
  }
  assert.notEqual(blockedAddress('not-an-address'), null);
});

test('a name with one private answer among public ones is refused, whatever the order', async () => {
  const answers: Record<string, string[]> = {
    'public.example': ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'],
    'second-private.example': ['93.184.216.34', '10.0.0.5'],
    'first-private.example': ['::ffff:192.168.1.1', '93.184.216.34'],
    'cgnat.example': ['100.64.12.1'],
    'empty.example': [],
  };
  const lookups: string[] = [];
  const resolve = async (host: string) => {
    lookups.push(host);
    if (!(host in answers)) throw new Error('ENOTFOUND');
    return answers[host];
  };
  assert.deepEqual(await resolvePublicTarget('public.example', resolve), { address: '93.184.216.34', family: 4 });
  for (const host of ['second-private.example', 'first-private.example', 'cgnat.example', 'empty.example', 'missing.example']) {
    assert.equal(await resolvePublicTarget(host, resolve), null, host);
  }
  // Internal by name alone: never resolved.
  lookups.length = 0;
  for (const host of ['localhost', 'api.localhost', 'youeye-control.youeye', 'app-notes.incus', 'printer.local', 'db.internal', 'nas.home.arpa', 'LOCALHOST.']) {
    assert.equal(await resolvePublicTarget(host, resolve), null, host);
  }
  assert.deepEqual(lookups, []);
  // Literals are checked as they are.
  assert.equal(await resolvePublicTarget('[::ffff:10.0.0.5]', resolve), null);
  assert.equal(await resolvePublicTarget('192.168.10.40', resolve), null);
  assert.deepEqual(await resolvePublicTarget('[2606:4700:4700::1111]', resolve), { address: '2606:4700:4700::1111', family: 6 });
  assert.deepEqual(checkedAddress('x.example', ['93.184.216.34', '10.0.0.5']), { refused: 'x.example resolves to 10.0.0.5, a private, loopback, link-local, CGNAT or reserved address' });
});

test('the pinned lookup sends the connection to the checked address, not to a second DNS answer', async () => {
  // A plain HTTP server on loopback stands for "the checked address"; the name is one no resolver knows.
  const server = http.createServer((_req, res) => res.end('pinned'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  try {
    const body = await new Promise<string>((resolve, reject) => {
      http.get({ host: 'no-such-name.invalid', port, lookup: pinnedLookup({ address: '127.0.0.1', family: 4 }), agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve(text));
      }).on('error', reject);
    });
    assert.equal(body, 'pinned');
  } finally {
    server.close();
  }
});
