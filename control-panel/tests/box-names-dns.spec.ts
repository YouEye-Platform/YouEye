// Run: node --import tsx --test tests/box-names-dns.spec.ts
// Every writer of the box's names in Pi-hole (setup, a domain change, a new server address, a restore, a DNS provider)
// goes through writeBoxNamesDns: Pi-hole's lines first, then every active app bridge with the addresses Pi-hole has
// now. The health pass reads the same names (readBoxNameAddresses): none before setup, null when Pi-hole is unreadable.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

type App = { subdomain?: string; domain?: string; noWebAddress?: boolean; routes?: Array<{ name: string }> };
const managed = ' # YouEye box host record';
function harness(options: { domain?: string; issuer?: string | null; piholeDown?: boolean; bridgesFail?: boolean;
  apps?: App[]; lines?: string[]; hostRecordsFail?: boolean; appsFail?: boolean; holdFirstRead?: Promise<void>;
  subdomains?: Record<string, string> } = {}) {
  const initial = options.lines ?? ['server=/lan/192.0.2.1', 'address=/old.example.test/192.0.2.20'];
  const withoutMark = (line: string) => line.endsWith(managed) ? line.slice(0, -managed.length) : line;
  let owned = new Set(initial.filter(line => line.endsWith(managed)).map(withoutMark));
  let lines = initial.map(withoutMark);
  const hostRecordWrites: string[][] = [];
  const calls: string[] = [];
  const bridges: Array<Array<{ name: string; ip: string }>> = [];
  const pihole = {
    getNameAddresses: async (names: string[]) => {
      if (options.piholeDown) throw new Error('Pi-hole is not running');
      const read = lines;
      // A reader that answers late with what it read (a health pass that read before a name change).
      if (options.holdFirstRead) { const hold = options.holdFirstRead; options.holdFirstRead = undefined; await hold; }
      return names.flatMap((name) => {
        const lines = read;
        const line = lines.find((candidate) => candidate.startsWith(`address=/${name}/`));
        return line ? [{ name, ip: line.slice(`address=/${name}/`.length) }] : [];
      });
    },
    setDomainDNS: async (domain: string, ip: string, oldDomain?: string) => {
      calls.push(`domain ${domain} ${ip} ${oldDomain ?? '-'}`);
      lines = lines.filter((line) => !line.startsWith(`address=/${domain}/`) && !(oldDomain && line.startsWith(`address=/${oldDomain}/`)));
      lines.push(`address=/${domain}/${ip}`);
    },
    setIdentityHostDNS: async (host: string, ip: string) => {
      calls.push(`identity ${host} ${ip}`);
      lines = lines.filter((line) => !line.startsWith(`address=/${host}/`));
      lines.push(`address=/${host}/${ip}`);
    },
    // As pihole-api.ts does it (its own spec checks the write): owned records replaced, a write only on change.
    setBoxHostRecords: async (records: Array<{ name: string; ip: string }>) => {
      if (options.hostRecordsFail) throw new Error('Pi-hole did not take the DNS lines');
      const wanted = records.map(({ name, ip }) => `host-record=${name},${ip}`).sort();
      const ours = (line: string) => owned.has(line);
      if (JSON.stringify(lines.filter(ours).sort()) === JSON.stringify(wanted)) return false;
      lines = [...lines.filter((line) => !ours(line)), ...wanted];
      owned = new Set(wanted);
      hostRecordWrites.push(wanted);
      return true;
    },
  };
  const helper = loadSource('lib/apps/box-names-dns.ts', (name) => {
    if (name === '@/lib/settings') return { settingsService: { getRaw: async () => ({ domain: options.domain ?? 'home.example.test', subdomains: options.subdomains ?? {} }) } };
    if (name === '@/lib/identity/config') return { getIdentityIssuerOrigin: async () => options.issuer === undefined ? 'https://id.home.example.test' : options.issuer };
    if (name === '@/lib/incus/app-network') {
      return { writeBoxNamesToAppBridges: async (names: Array<{ name: string; ip: string }>) => {
        if (options.bridgesFail) throw new Error('Incus is not answering');
        bridges.push(names); return { changed: ['notes'], failed: [] };
      } };
    }
    if (name === './pihole-api') return pihole;
    if (name === '@/lib/market/metadata') {
      return { listInstalledApps: async () => { if (options.appsFail) throw new Error('an install record is unreadable'); return options.apps ?? []; } };
    }
    if (name === '@/lib/market/app-routes') return loadSource('lib/market/app-routes.ts', () => ({}));
    throw new Error(`Unexpected dependency ${name}`);
  }, { console: { log() {}, warn() {}, error() {} } });
  return { module: helper, calls, bridges, lines: () => lines, hostRecordWrites };
}

/** The health pass's state is on globalThis (shared by every copy of the module): each test starts it afresh. */
function freshHealthPass() {
  const state = (globalThis as Record<symbol, { checkedAt: number } | undefined>)[Symbol.for('youeye.box-host-records-pass')];
  if (state) state.checkedAt = 0;
}

/** The host records of the Control Panel's, Pi-hole's and Drive's pages under their default names (platformHosts). */
function pages(domain: string, ip: string): string[] {
  return [`host-record=control.${domain},${ip}`, `host-record=dns.${domain},${ip}`, `host-record=drive.${domain},${ip}`];
}

test('a domain change: Pi-hole first, then every bridge with the address Pi-hole now gives', async () => {
  const h = harness();
  await h.module.writeBoxNamesDns('home.example.test', '192.0.2.30', { oldDomain: 'old.example.test' });
  assert.deepEqual(h.calls, ['domain home.example.test 192.0.2.30 old.example.test']);
  assert.deepEqual(h.lines(), ['server=/lan/192.0.2.1', 'address=/home.example.test/192.0.2.30',
    ...pages('home.example.test', '192.0.2.30'), 'host-record=id.home.example.test,192.0.2.30']);
  // The bridges get the domain's address, and the identity host answered whole (local).
  assert.deepEqual(h.bridges, [[{ name: 'home.example.test', ip: '192.0.2.30' }, { name: 'id.home.example.test', ip: '192.0.2.30', local: true }]]);
});

test('the identity host outside the domain: its own Pi-hole line, and its own lines on every bridge', async () => {
  const h = harness({ issuer: 'https://id.old.example.test' });
  await h.module.writeBoxNamesDns('home.example.test', '192.0.2.30', { identityHost: 'id.old.example.test' });
  assert.deepEqual(h.calls, ['domain home.example.test 192.0.2.30 -', 'identity id.old.example.test 192.0.2.30']);
  assert.deepEqual(h.bridges, [[{ name: 'home.example.test', ip: '192.0.2.30' }, { name: 'id.old.example.test', ip: '192.0.2.30', local: true }]]);
  // Under the domain it needs no line of its own: the wildcard answers it.
  const inside = harness();
  await inside.module.writeBoxNamesDns('home.example.test', '192.0.2.30', { identityHost: 'id.home.example.test' });
  assert.deepEqual(inside.calls, ['domain home.example.test 192.0.2.30 -']);
  assert.deepEqual(inside.bridges, [[{ name: 'home.example.test', ip: '192.0.2.30' }, { name: 'id.home.example.test', ip: '192.0.2.30', local: true }]]);
});

test('a bridge write that fails leaves Pi-hole written and the caller untroubled: the health pass adds it', async () => {
  const h = harness({ bridgesFail: true });
  await h.module.writeBoxNamesDns('home.example.test', '192.0.2.30');
  assert.deepEqual(h.calls, ['domain home.example.test 192.0.2.30 -']);
});

test('the health pass\'s names: none before setup, Pi-hole\'s addresses, null when Pi-hole is unreadable', async () => {
  assert.deepEqual(await harness({ domain: '' }).module.readBoxNameAddresses(), []);
  const h = harness({ domain: 'old.example.test', issuer: 'https://id.old.example.test' });
  assert.deepEqual(await h.module.readBoxNameAddresses(), [{ name: 'old.example.test', ip: '192.0.2.20' },
    { name: 'id.old.example.test', ip: '192.0.2.20', local: true }]);
  // No issuer: only the domain.
  assert.deepEqual(await harness({ domain: 'old.example.test', issuer: null }).module.readBoxNameAddresses(), [{ name: 'old.example.test', ip: '192.0.2.20' }]);
  // A domain without a Pi-hole line yet has no lines: the bridge forwards it to Pi-hole, as before.
  assert.deepEqual(await harness({ domain: 'new.example.test' }).module.readBoxNameAddresses(), []);
  assert.equal(await harness({ piholeDown: true }).module.readBoxNameAddresses(), null);
});

test('Pi-hole gets a host record for each of the box\'s names, so their AAAA is answered with no data', async () => {
  const apps: App[] = [{ subdomain: 'notes', domain: 'home.example.test' }, { subdomain: 'Wiki' },
    { subdomain: 'files', noWebAddress: true }, { subdomain: 'books', routes: [{ name: 'api' }] }, { subdomain: 'bad_label' }];
  const h = harness({ apps, lines: ['server=/lan/192.0.2.1', 'address=/home.example.test/192.0.2.20',
    'host-record=nas.home.example.test,192.0.2.50', `host-record=gone.home.example.test,192.0.2.20${managed}`] });
  freshHealthPass();
  assert.equal(await h.module.reconcileBoxHostRecords(1_000_000), true);
  assert.deepEqual(h.lines(), ['server=/lan/192.0.2.1', 'address=/home.example.test/192.0.2.20', 'host-record=nas.home.example.test,192.0.2.50',
    'host-record=books-api.home.example.test,192.0.2.20', 'host-record=books.home.example.test,192.0.2.20',
    ...pages('home.example.test', '192.0.2.20'), 'host-record=id.home.example.test,192.0.2.20', 'host-record=notes.home.example.test,192.0.2.20',
    'host-record=wiki.home.example.test,192.0.2.20'],
  'the household\'s own record stays; a removed app\'s goes; an app without a web page or a valid name has none; the '
    + 'domain itself never has one (its NS, MX and TXT must come from its name servers)');
  // Nothing changed: nothing written (each write reloads Pi-hole's DNS).
  assert.equal(await h.module.syncBoxHostRecords(), false);
  assert.equal(h.hostRecordWrites.length, 1);
  // Before setup, or without an address line for the domain: no records, and none are guessed.
  assert.equal(await harness({ domain: '' }).module.syncBoxHostRecords(), false);
  const unplaced = harness({ domain: 'new.example.test', apps });
  await unplaced.module.syncBoxHostRecords();
  assert.deepEqual(unplaced.hostRecordWrites, []);
});

test('the Control Panel, Pi-hole\'s page and a dashboard on its own name get host records, under the names the owner chose', async () => {
  const h = harness({ subdomains: { control: 'Admin', dns: 'pihole', ui: 'home', identity: 'login' },
    issuer: 'https://login.home.example.test', lines: ['address=/home.example.test/192.0.2.20',
      `host-record=control.home.example.test,192.0.2.20${managed}`] });
  assert.equal(await h.module.syncBoxHostRecords(), true);
  assert.deepEqual(h.lines().filter((line) => line.startsWith('host-record=')), ['host-record=admin.home.example.test,192.0.2.20',
    'host-record=drive.home.example.test,192.0.2.20', 'host-record=home.home.example.test,192.0.2.20', 'host-record=login.home.example.test,192.0.2.20',
    'host-record=pihole.home.example.test,192.0.2.20'], 'a page\'s old name loses its record');
  // The dashboard without a name of its own is the domain itself: never a record (its NS, MX and TXT stay upstream).
  const plain = harness({ subdomains: { ui: '' }, lines: ['address=/home.example.test/192.0.2.20'] });
  await plain.module.syncBoxHostRecords();
  assert.deepEqual(plain.lines().filter((line) => line.startsWith('host-record=')), [...pages('home.example.test', '192.0.2.20'),
    'host-record=id.home.example.test,192.0.2.20']);
});

test('a domain change moves the host records, the identity host outside the domain keeps its own address', async () => {
  const h = harness({ issuer: 'https://id.old.example.test', apps: [{ subdomain: 'notes' }],
    lines: ['server=/lan/192.0.2.1', 'address=/old.example.test/192.0.2.20', `host-record=id.old.example.test,192.0.2.20${managed}`,
      `host-record=notes.old.example.test,192.0.2.20${managed}`, 'host-record=nas.old.example.test,192.0.2.50'] });
  await h.module.writeBoxNamesDns('home.example.test', '192.0.2.30', { oldDomain: 'old.example.test', identityHost: 'id.old.example.test' });
  assert.deepEqual(h.lines().filter((line) => line.startsWith('host-record=')), ['host-record=nas.old.example.test,192.0.2.50', ...pages('home.example.test', '192.0.2.30'),
    'host-record=id.old.example.test,192.0.2.30', 'host-record=notes.home.example.test,192.0.2.30']);
  // Host records that can't be worked out never fail the change (a restore, setup): the box's old ones go, so the
  // new wildcard answers the names at the new address, and the health pass writes them at its next turn.
  const unreadable = harness({ appsFail: true, apps: [{ subdomain: 'notes' }], lines: ['address=/home.example.test/192.0.2.20',
    `host-record=notes.home.example.test,192.0.2.20${managed}`, `host-record=id.home.example.test,192.0.2.20${managed}`,
    'host-record=nas.home.example.test,192.0.2.5'] });
  await unreadable.module.writeBoxNamesDns('home.example.test', '192.0.2.30');
  assert.deepEqual(unreadable.lines().filter((line) => line.startsWith('host-record=')), ['host-record=nas.home.example.test,192.0.2.5'],
    'the box\'s records went, a record of the owner\'s stays');
  await assert.rejects(unreadable.module.syncBoxHostRecords(), /unreadable/, 'the health pass itself still throws, and tries again');
  // Pi-hole refusing even their removal: the change fails, as for a wildcard line it refuses (records at the old
  // address must not stay unnoticed).
  const failing = harness({ hostRecordsFail: true, lines: ['address=/home.example.test/192.0.2.20', 'host-record=id.home.example.test,192.0.2.20'] });
  await assert.rejects(failing.module.writeBoxNamesDns('home.example.test', '192.0.2.30'), /did not take/);
  assert.deepEqual(failing.calls, ['domain home.example.test 192.0.2.30 -']);
  await assert.rejects(failing.module.syncBoxHostRecords(), /did not take/);
});

test('a health pass that read the old address writes before a name change\'s records, never after', async () => {
  freshHealthPass();
  let release!: () => void;
  const h = harness({ apps: [{ subdomain: 'notes' }], lines: ['address=/home.example.test/192.0.2.20'],
    holdFirstRead: new Promise<void>((resolve) => { release = resolve; }) });
  const pass = h.module.reconcileBoxHostRecords(1_000_000);
  await new Promise((resolve) => setImmediate(resolve));
  // The address changes while the pass holds the old one.
  const change = h.module.writeBoxNamesDns('home.example.test', '192.0.2.30');
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([pass, change]);
  assert.deepEqual(h.lines().filter((line) => line.startsWith('host-record=')), [...pages('home.example.test', '192.0.2.30'),
    'host-record=id.home.example.test,192.0.2.30', 'host-record=notes.home.example.test,192.0.2.30']);
});

test('after host records failed at a name change, the next health pass writes them without waiting five minutes', async () => {
  freshHealthPass();
  const h = harness({ lines: ['address=/home.example.test/192.0.2.20'], apps: [{ subdomain: 'notes' }] });
  assert.equal(await h.module.reconcileBoxHostRecords(9_000_000), true);
  const failing = harness({ appsFail: true });
  await failing.module.writeBoxNamesDns('home.example.test', '192.0.2.30');
  // Another copy of the module (Next.js loads it more than once) sees it: the pass runs one minute later.
  h.lines().splice(0, h.lines().length, 'address=/home.example.test/192.0.2.30');
  assert.equal(await h.module.reconcileBoxHostRecords(9_000_000 + 60_000), true);
  assert.deepEqual(h.lines().filter((line) => line.startsWith('host-record=')), [...pages('home.example.test', '192.0.2.30'),
    'host-record=id.home.example.test,192.0.2.30', 'host-record=notes.home.example.test,192.0.2.30']);
});

test('the health pass compares the host records at most every five minutes', async () => {
  freshHealthPass();
  const base = 1_000_000;
  const h = harness({ lines: ['address=/home.example.test/192.0.2.20'], apps: [{ subdomain: 'notes' }] });
  assert.equal(await h.module.reconcileBoxHostRecords(base), true);
  h.lines().length = 0;
  assert.equal(await h.module.reconcileBoxHostRecords(base + 4 * 60_000), false, 'not yet');
  assert.equal(h.hostRecordWrites.length, 1);
  h.lines().push('address=/home.example.test/192.0.2.20');
  assert.equal(await h.module.reconcileBoxHostRecords(base + 5 * 60_000), true);
  assert.equal(h.hostRecordWrites.length, 2);
});
