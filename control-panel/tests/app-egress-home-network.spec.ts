// An app's egress rules with the home network switch (appEgressRuleList): the home network ranges and the internet
// are rejected as complements that never cover the app's own network, incusbr0 or the box's own address (Incus applies
// every reject before any allow), and an app installed before the switch keeps its rule list exactly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { appEgressRuleList, appNatWanted, appReachOf, isOfficeApp, HOME_NETWORK_RANGES } from '../src/lib/incus/app-network';
import { cidrContains, cidrOverlaps, cidrSubtract, parseCIDR } from '../src/lib/incus/app-network-ipam';

const input = {
  appId: 'example',
  leaseCIDR: '10.76.0.0/27',
  pools: ['10.76.0.0/16'],
  core: { ui: '10.75.26.15', postgres: '10.75.26.10', control: '10.75.26.16', caddy: '10.75.26.13', pihole: '10.75.26.14', pointer: '10.75.26.17' },
  coreSubnet: '10.75.26.0/24',
  boxAddress: '192.168.1.20',
};
const needs = { needsSharedDb: false, needsSSO: true };

// The list every app had before the switch (0.6.21), for this input.
const TODAY = [
  { action: 'allow', destination: '10.76.0.0/27', description: 'own app subnet: peers, gateway DNS, and proxied doorways' },
  { action: 'allow', protocol: 'tcp', destination: '10.75.26.15/32', destination_port: '3000', description: 'UI bridge' },
  { action: 'allow', protocol: 'tcp', destination: '10.75.26.16/32', destination_port: '3001', description: 'identity service' },
  { action: 'reject', protocol: 'tcp', destination: '10.75.26.16/32', destination_port: '3000', description: 'block CP dashboard' },
  { action: 'reject', destination: '10.75.26.10/32', description: 'block Postgres (non-DB app)' },
  { action: 'reject', destination: '10.75.26.13/32', description: 'block Caddy administration' },
  { action: 'reject', destination: '10.75.26.14/32', description: 'block Pi-Hole administration' },
  { action: 'reject', destination: '10.75.26.17/32', description: 'block direct Pointer access; use the app gateway' },
  ...['10.76.0.32/27', '10.76.0.64/26', '10.76.0.128/25', '10.76.1.0/24', '10.76.2.0/23', '10.76.4.0/22', '10.76.8.0/21',
    '10.76.16.0/20', '10.76.32.0/19', '10.76.64.0/18', '10.76.128.0/17'].map((destination) => ({
    action: 'reject', destination, description: 'default-deny routed traffic to app pool outside 10.76.0.0/27',
  })),
];

const rejects = (rules: Array<Record<string, string>>) => rules.filter((rule) => rule.action === 'reject');
const covers = (rule: Record<string, string>, cidr: string) => cidrOverlaps(rule.destination, cidr);

test('an app installed before the switch (no lanAccess) keeps its rule list exactly, whatever its internet', () => {
  assert.deepEqual(appEgressRuleList(input, needs), TODAY);
  assert.deepEqual(appEgressRuleList(input, { ...needs, internet: false }), TODAY);
  assert.deepEqual(appEgressRuleList(input, { ...needs, internet: true }), TODAY);
  // incusbr0's subnet is needed only for the new rules.
  assert.deepEqual(appEgressRuleList({ ...input, coreSubnet: null }, needs), TODAY);
});

test('home network on with the internet: today\'s list', () => {
  assert.deepEqual(appEgressRuleList(input, { ...needs, lanAccess: true, internet: true }), TODAY);
});

test('home network off: every home range is rejected except the app\'s own network, incusbr0 and the box', () => {
  const rules = appEgressRuleList(input, { ...needs, lanAccess: false, internet: true });
  assert.deepEqual(rules.slice(0, TODAY.length), TODAY);
  const added = rules.slice(TODAY.length);
  assert.ok(added.every((rule) => rule.action === 'reject' && !rule.protocol && !rule.destination_port));
  for (const rule of added) {
    for (const kept of [input.leaseCIDR, input.coreSubnet, `${input.boxAddress}/32`]) {
      assert.equal(covers(rule, kept), false, `${rule.destination} covers ${kept}`);
    }
  }
  // Every allowed core address stays outside every reject but its own port-specific one.
  for (const allowed of rules.filter((rule) => rule.action === 'allow')) {
    for (const rule of added) assert.equal(covers(rule, allowed.destination), false, `${rule.destination} shadows ${allowed.destination}`);
  }
  // The rejects cover the rest of each range, address for address.
  for (const range of HOME_NETWORK_RANGES) {
    const inRange = added.filter((rule) => cidrContains(range, rule.destination));
    const kept = [input.leaseCIDR, input.coreSubnet, `${input.boxAddress}/32`].filter((cidr) => cidrContains(range, cidr));
    const size = (cidr: string) => parseCIDR(cidr).size;
    assert.equal(inRange.reduce((sum, rule) => sum + size(rule.destination), 0) + kept.reduce((sum, cidr) => sum + size(cidr), 0), size(range), range);
  }
  // A printer on the home network, a NAS on another private range, a Tailscale address: rejected.
  for (const device of ['192.168.1.30/32', '10.0.0.5/32', '172.16.4.4/32', '100.100.100.100/32', '169.254.1.1/32']) {
    assert.ok(added.some((rule) => cidrContains(rule.destination, device)), device);
  }
  // Public addresses stay open.
  assert.ok(!added.some((rule) => covers(rule, '1.1.1.1/32')));
});

test('internet off with the home network on: everything outside the home ranges is rejected, nothing inside', () => {
  const rules = appEgressRuleList(input, { ...needs, lanAccess: true, internet: false });
  const added = rules.slice(TODAY.length);
  assert.ok(added.length > 0);
  for (const rule of added) {
    assert.equal(rule.action, 'reject');
    for (const range of HOME_NETWORK_RANGES) assert.equal(covers(rule, range), false, `${rule.destination} covers ${range}`);
  }
  assert.ok(added.some((rule) => cidrContains(rule.destination, '1.1.1.1/32')));
  assert.ok(added.some((rule) => cidrContains(rule.destination, '8.8.8.8/32')));
  assert.ok(added.some((rule) => cidrContains(rule.destination, '223.255.255.255/32')));
  // DHCP's discovery (to 255.255.255.255) and multicast stay on the app's own link: never rejected.
  for (const local of ['255.255.255.255/32', '224.0.0.251/32', '239.255.255.250/32']) {
    assert.equal(added.some((rule) => cidrContains(rule.destination, local)), false, local);
  }
});

test('a box address outside the home ranges is kept out of the internet rejects too; an unknown one is no hole', () => {
  const publicBox = appEgressRuleList({ ...input, boxAddress: '203.0.113.7' }, { ...needs, lanAccess: true, internet: false });
  assert.ok(!publicBox.some((rule) => rule.action === 'reject' && covers(rule, '203.0.113.7/32')));
  const unknown = appEgressRuleList({ ...input, boxAddress: null }, { ...needs, lanAccess: false });
  assert.ok(rejects(unknown).some((rule) => cidrContains(rule.destination, '192.168.1.20/32')));
});

test('the new rules need incusbr0\'s subnet', () => {
  assert.throws(() => appEgressRuleList({ ...input, coreSubnet: null }, { ...needs, lanAccess: false }), /incusbr0/);
});

test('a box on a 10.x home network: its address stays reachable inside 10/8', () => {
  const rules = appEgressRuleList({ ...input, boxAddress: '10.0.0.2' }, { ...needs, lanAccess: false });
  assert.ok(!rejects(rules).some((rule) => covers(rule, '10.0.0.2/32')));
  assert.ok(rejects(rules).some((rule) => cidrContains(rule.destination, '10.0.0.3/32')));
});

test('cidrSubtract leaves out nested and outside exclusions', () => {
  assert.deepEqual(cidrSubtract('10.0.0.0/30', ['10.0.0.1/32']), ['10.0.0.0/32', '10.0.0.2/31']);
  assert.deepEqual(cidrSubtract('10.0.0.0/30', ['192.168.0.0/16']), ['10.0.0.0/30']);
  assert.deepEqual(cidrSubtract('10.0.0.0/30', ['10.0.0.0/8']), []);
  assert.deepEqual(cidrSubtract('10.0.0.0/29', ['10.0.0.0/30', '10.0.0.1/32', '10.0.0.6/32']), ['10.0.0.4/31', '10.0.0.7/32']);
  assert.deepEqual(cidrSubtract('0.0.0.0/0', ['0.0.0.0/1']), ['128.0.0.0/1']);
  assert.deepEqual(cidrSubtract('0.0.0.0/0', ['128.0.0.0/1']), ['0.0.0.0/1']);
  assert.deepEqual(cidrSubtract('255.255.255.252/30', ['255.255.255.255/32']), ['255.255.255.252/31', '255.255.255.254/32']);
  assert.throws(() => cidrSubtract('10.0.0.0/8', ['10.0.0.1/8']), /network address/);
});

test('cidrSubtract covers exactly the addresses that are left, once each', () => {
  let seed = 7;
  const next = (below: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % below; };
  for (let round = 0; round < 200; round++) {
    const excluded = Array.from({ length: 1 + next(5) }, () => {
      const prefix = 24 + next(9);
      const size = 2 ** (32 - prefix);
      return `10.9.8.${Math.floor(next(256) / size) * size}/${prefix}`;
    });
    const left = cidrSubtract('10.9.8.0/24', excluded);
    for (let host = 0; host < 256; host++) {
      const inside = (cidr: string) => cidrContains(cidr, `10.9.8.${host}/32`);
      assert.equal(left.filter(inside).length, excluded.some(inside) ? 0 : 1, `${host} of ${excluded.join(' ')}`);
    }
  }
});

test('the record\'s reach: absent stays absent; NAT follows internet or home network', () => {
  assert.deepEqual(appReachOf({}), {});
  assert.deepEqual(appReachOf({ lanAccess: 'yes', internet: 1 }), {});
  assert.deepEqual(appReachOf({ lanAccess: false, internet: true }), { lanAccess: false, internet: true });
  assert.equal(appNatWanted({}), null);
  assert.equal(appNatWanted({ lanAccess: true }), null);
  assert.equal(appNatWanted({ internet: false }), false);
  assert.equal(appNatWanted({ internet: false, lanAccess: true }), true);
  assert.equal(appNatWanted({ internet: true, lanAccess: false }), true);
});

test('connections work with the home network off on both sides', async () => {
  // The consumer reaches the target through its own NIC on the target's network, which carries only the connection's
  // own ACL; the app's policy is on eth0 alone and never names the connection's ACL.
  const { readFileSync } = await import('node:fs');
  const network = readFileSync(new URL('../src/lib/incus/app-network.ts', import.meta.url), 'utf8');
  assert.match(network, /name: ifName,\n\s+'security\.acls': aclName,\n\s+'security\.acls\.default\.egress\.action': 'reject',/);
  assert.match(network, /if \(devices\.eth0\) \{[\s\S]{0,700}'security\.acls': name,/);
  // The target calls back the consumer's connection NIC, an address inside the target's own network: allowed, and
  // no reject of the target's (home network off) covers it.
  const target = appEgressRuleList(input, { ...needs, lanAccess: false, internet: false });
  const callback = '10.76.0.9/32';
  assert.ok(target.some((rule) => rule.action === 'allow' && cidrContains(rule.destination, callback)));
  assert.ok(!rejects(target).some((rule) => covers(rule, callback)));
});

test('an office app whose manifest can\'t be read now keeps its rule for Drive; one that is not installed has none', async () => {
  const withDrive = { ...input, core: { ...input.core, drive: '10.75.26.20' } };
  const office = appEgressRuleList(withDrive, { ...needs, opensWopi: true });
  const unreadable = async () => { throw new Error('The installed app manifest could not be read.'); };
  assert.equal(await isOfficeApp('office', office, unreadable), true);
  assert.equal(await isOfficeApp('notes', appEgressRuleList(withDrive, needs), unreadable), false);
  assert.equal(await isOfficeApp('office', [], unreadable), false, 'its first rules');
  assert.equal(await isOfficeApp('office', office, async () => null), false, 'not installed');
  assert.equal(await isOfficeApp('office', office, async () => ({ wopi: false })), false, 'its manifest says so now');
  assert.equal(await isOfficeApp('office', [], async () => ({ wopi: true })), true);
});

test('only an office app gets a rule for Drive, whatever its other choices; no other app\'s list changes', () => {
  const withDrive = { ...input, core: { ...input.core, drive: '10.75.26.20' } };
  assert.deepEqual(appEgressRuleList(withDrive, needs), TODAY);
  assert.deepEqual(appEgressRuleList(input, { ...needs, opensWopi: true }), TODAY, 'no Drive on the box');
  for (const reach of [{}, { lanAccess: false, internet: false }, { lanAccess: false, internet: true }, { lanAccess: true, internet: false }]) {
    const rules = appEgressRuleList(withDrive, { ...needs, ...reach, opensWopi: true });
    const drive = rules.filter((rule) => rule.destination === '10.75.26.20/32');
    assert.deepEqual(drive.map(({ action, protocol, destination_port }) => [action, protocol, destination_port]), [['allow', 'tcp', '8093']]);
    for (const rule of rejects(rules)) assert.equal(covers(rule, '10.75.26.20/32'), false, `${rule.destination} would shadow it`);
  }
});
