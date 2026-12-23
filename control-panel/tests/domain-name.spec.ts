// Run: node --import tsx --test tests/domain-name.spec.ts
// One check for the box's domain (lib/domain-name.ts), used by every route that takes one: an address change
// (Settings, `youeye domain set`), first setup, the domain before setup and a certificate order; and the same label
// rules for local DNS records, where one label (a LAN host) is a name too.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as nextServer from 'next/server';
import * as domainName from '../src/lib/domain-name';
import { domainNameProblem, normalizeDomainName, recordNameProblem } from '../src/lib/domain-name';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const ACCEPTED = ['home.my-site.com', 'new.rename-gate.example.test', 'a1.b2.example', 'xn--bcher-kva.example', 'box.test',
  'youeye.home', '9lives.example', 'a.b', 'home.xn--p1ai', `${'a'.repeat(63)}.example`,
  // 189 characters (three labels of 61 and one of 3, joined by dots): an app's 63-character label in front stays within 253.
  [...Array(3)].map(() => 'a'.repeat(61)).join('.') + '.' + 'b'.repeat(3)];
const REFUSED = ['-a.example', 'a-.example', 'a..example', 'example', `${'a'.repeat(64)}.example`, '1.2.3.4', '', '.example',
  'my_site.example', 'home.example.123', 'émile.example', 'a b.example', '*.example', 'home.example/x',
  [...Array(3)].map(() => 'a'.repeat(61)).join('.') + '.' + 'b'.repeat(4)];
const LONGEST_RECORD = [...Array(4)].map(() => 'a'.repeat(61)).join('.') + '.' + 'b'.repeat(5);

test('the box domain: every valid name is accepted, and each kind of wrong one refused with its reason', () => {
  for (const name of ACCEPTED) assert.equal(domainNameProblem(name), null, `${name.length} ${name.slice(0, 40)}`);
  for (const name of REFUSED) assert.equal(typeof domainNameProblem(name), 'string', `${name.length} ${name.slice(0, 40)}`);
  assert.match(domainNameProblem('1.2.3.4')!, /not an IP address/);
  assert.match(domainNameProblem('example')!, /at least two parts/);
  assert.match(domainNameProblem('a..example')!, /no empty parts/);
  assert.match(domainNameProblem(`${'a'.repeat(64)}.example`)!, /63 characters/);
  assert.match(domainNameProblem('-a.example')!, /does not start or end with a hyphen/);
  assert.match(domainNameProblem(REFUSED[REFUSED.length - 1])!, /189 characters at most/);
});

test('a domain is stored trimmed, lower-cased and without trailing dots', () => {
  assert.equal(normalizeDomainName('  Home.My-Site.COM. '), 'home.my-site.com');
  assert.equal(normalizeDomainName('home.example..'), 'home.example');
  assert.equal(domainNameProblem(normalizeDomainName('Home.My-Site.COM.')), null);
});

test('a local DNS record name may be one label; otherwise the same rules', () => {
  for (const name of ['nas', 'printer-2', 'nas.lan', 'home.my-site.com', LONGEST_RECORD]) assert.equal(recordNameProblem(name), null, name);
  assert.equal(recordNameProblem(normalizeDomainName(' NAS.Lan. ')), null);
  for (const name of ['-nas', 'nas-', 'a..b', '1.2.3.4', '1234', '', 'my_nas', `${'a'.repeat(64)}`, `${LONGEST_RECORD}b`]) {
    assert.equal(typeof recordNameProblem(name), 'string', name);
  }
});

/** One route file with its imports replaced (an unexpected import throws). */
function load(path: string, dependencies: Record<string, unknown>) {
  const output = ts.transpileModule(read(path), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const exports: Record<string, any> = {};
  new Function('require', 'exports', 'console', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports, { error() {}, log() {}, warn() {} });
  return exports;
}
const request = (body: unknown) => ({ headers: new Headers({ 'X-CSRF-Token': 'csrf' }), json: async () => body });
const auth = { getSession: async () => ({ isAdmin: true, username: 'owner', authMethod: 'session' }), verifyCSRFToken: async () => true };

test('an address change (Settings, `youeye domain set`) takes a hyphen or digit in a later label, lower-cased', async () => {
  const applied: Array<{ domain?: string }> = [];
  const route = load('src/app/api/setup/reconfigure/route.ts', {
    '@/lib/market/update-admission': { withUserOperationLockWait: (run: () => unknown) => run() },
    '@/lib/auth': auth,
    '@/lib/auth/setup-names': { isReservedSetupDomain: () => false, RESERVED_SETUP_DOMAIN_ERROR: 'reserved' },
    '@/lib/reconfigure': { reconfigure: async (req: { domain?: string }) => { applied.push(req); return { newUrl: `https://${req.domain}` }; },
      reconfigureErrorEvent: (error: Error) => ({ error: error.message }) },
    '@/lib/ui/site-name': { siteNameProblem: () => null },
    '@/lib/identity/name': { identityNameProblem: () => null },
    '@/lib/domain-name': domainName,
  });
  for (const name of ['home.my-site.com', 'New.Rename-Gate.Example.Test.', 'a1.b2.example', 'xn--bcher-kva.example']) {
    const response: Response = await route.POST(request({ domain: name }));
    assert.equal(response.status, 200, name);
    await response.text();
  }
  assert.deepEqual(applied.map(req => req.domain), ['home.my-site.com', 'new.rename-gate.example.test', 'a1.b2.example', 'xn--bcher-kva.example']);
  for (const name of ['-a.example', 'a-.example', 'a..example', 'example', `${'a'.repeat(64)}.example`, '1.2.3.4']) {
    const response: Response = await route.POST(request({ domain: name }));
    assert.equal(response.status, 400, name);
    assert.equal((await response.json()).error, domainNameProblem(normalizeDomainName(name)));
  }
  assert.equal(applied.length, 4, 'nothing refused reached the change');
});

test('a certificate order takes the same names', async () => {
  const orders: string[] = [];
  const route = load('src/app/api/tls/acme/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': auth,
    '@/lib/acme/client': { startOrder: async (domain: string) => { orders.push(domain); return { orderId: '1', challenges: [] }; } },
    '@/lib/caddy/client': {},
    '@/lib/acme/mutation': { withTlsMutation: (_method: string, run: () => unknown) => run() },
    '@/lib/domain-name': domainName,
  });
  assert.equal((await route.POST(request({ domain: 'Home.My-Site.com' }))).status, 200);
  assert.equal((await route.POST(request({ domain: 'a..example' }))).status, 400);
  assert.deepEqual(orders, ['home.my-site.com']);
});

test('every route that takes the box domain or a record name uses the one check', () => {
  for (const path of ['src/app/api/domain/route.ts', 'src/app/api/setup/reconfigure/route.ts', 'src/app/api/tls/acme/route.ts',
    'src/app/api/setup/run/route.ts']) {
    const source = read(path);
    assert.match(source, /domainNameProblem\(/, path);
    assert.match(source, /normalizeDomainName\(/, path);
    assert.doesNotMatch(source, /domainRegex/, path);
  }
  for (const path of ['src/app/api/apps/pihole/dns-records/route.ts', 'src/app/api/apps/pihole/cname-records/route.ts']) {
    const source = read(path);
    assert.match(source, /const domain = normalizeDomainName\(body\.domain\)/, path);
    assert.match(source, /recordNameProblem\(domain\)/, path);
    assert.doesNotMatch(source, /domainRegex/, path);
  }
  assert.match(read('src/app/api/apps/pihole/cname-records/route.ts'), /const target = normalizeDomainName\(body\.target\)/);
  assert.match(read('src/app/api/apps/pihole/cname-records/route.ts'), /recordNameProblem\(target\)/);
  // The DNS embed's routes write the same records: the same check, the same stored form.
  for (const path of ['src/app/api/ui-bridge/dns/records/route.ts', 'src/app/api/ui-bridge/dns/cname/route.ts']) {
    const source = read(path);
    assert.match(source, /const name = normalizeDomainName\(String\(domain\)\)/, path);
    assert.match(source, /recordNameProblem\(name\)/, path);
  }
  assert.match(read('src/app/api/ui-bridge/dns/cname/route.ts'), /recordNameProblem\(to\)/);
  // An A record is written and removed as pihole-api takes it: the address first.
  const records = read('src/app/api/apps/pihole/dns-records/route.ts');
  assert.match(records, /addDNSRecord\(ip, domain\)/);
  assert.match(records, /removeDNSRecord\(ip, domain\)/);
});
