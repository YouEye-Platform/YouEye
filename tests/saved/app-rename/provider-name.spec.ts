/**
 * A name the box takes but a connected DNS provider does not: its form (lib/dns-providers/domain.ts
 * `normalizeDomainInput`: a top label of letters only), or a zone the saved token cannot reach. The change's TLS step
 * asks the provider past the change's first stage, so such a name must be refused before anything moves, not left as a
 * change every run fails the same way. The engine
 * (control-panel/src/lib/reconfigure/index.ts) runs here against an in-memory box on `a.test` with a provider connected.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as recovery from '../../../control-panel/src/lib/reconfigure/recovery';
import * as domain from '../../../control-panel/src/lib/dns-providers/domain';
import { changePointerIdentity, IdentityRecoveryIncompleteError } from '../../../control-panel/src/lib/pointer/identity-rename';
import type { ReconfigureJournal } from '../../../control-panel/src/lib/reconfigure/journal';

const root = join(import.meta.dirname, '../../../control-panel');
// The Control Panel's own packages: the repository root has none (a checkout installs them in control-panel/).
const fromControlPanel = createRequire(join(root, 'package.json'));
const ts: typeof import('typescript') = fromControlPanel('typescript');
const engineCode = ts.transpileModule(readFileSync(join(root, 'src/lib/reconfigure/index.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const SUBDOMAINS = { identity: 'id', control: 'control', ui: 'ui' };
const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));

/**
 * A box on a.test with a DNS provider connected for it. `provider` holds what it was asked, `caddy` Caddy's moves,
 * `requests` the kept requests; `zones` are the zones its token reaches (null: it does not answer). Its TLS step's full
 * check (with the write test) of a name it has stops the test.
 */
function boxWithProvider(zones: string[] | null = ['example.org', 'a.test'], { connected = true } = {}) {
  const box = {
    settings: { domain: 'a.test', subdomains: { ...SUBDOMAINS }, site_name: 'Home' } as Record<string, unknown>,
    journal: null as ReconfigureJournal | null,
    savedJournals: [] as ReconfigureJournal[],
    provider: [] as string[],
    caddy: [] as string[],
    requests: [] as unknown[],
    events: [] as Array<{ step: string; status: string; message?: string }>,
  };
  const modules: Record<string, unknown> = {
    '@/lib/settings': { settingsService: {
      getRaw: async () => clone(box.settings),
      setRaw: async (patch: Record<string, unknown>) => { box.settings = { ...box.settings, ...clone(patch) }; },
    } },
    './journal': {
      processStartTime: 2,
      readReconfigureJournal: async () => clone(box.journal),
      saveReconfigureJournal: async (journal: ReconfigureJournal) => { box.journal = clone(journal); box.savedJournals.push(clone(journal)); },
      clearReconfigureJournal: async () => { box.journal = null; },
      saveReconfigureRequest: async (request: unknown) => { box.requests.push(request); },
      readReconfigureRequest: async () => null,
      clearReconfigureRequest: async () => undefined,
    },
    './recovery': { ...recovery, scheduleRenameRecovery: () => undefined },
    '@/lib/health/box-ready': { waitForBoxReady: async () => undefined, boxWaitingMessage: () => '', namesChangeProbes: {} },
    '@/lib/caddy/client': {
      getConfig: async () => ({}), setConfig: async () => undefined, setDomain: async (name: string) => { box.caddy.push(name); },
      ensureIdentityRoute: async () => undefined, reconcileManagedRoutes: async () => undefined,
      movePageFrameDomain: () => undefined, dropRepeatedPolicySubjects: () => undefined,
    },
    '@/lib/identity/config': {
      identityConfigFromSettings: (raw: { domain: string; subdomains?: Record<string, string> }) =>
        ({ externalUrl: `https://${raw.subdomains?.identity || 'id'}.${raw.domain}` }),
    },
    '@/lib/identity/location': { IDENTITY_PORT: 9000, identityContainer: async () => 'youeye-id' },
    '@/lib/market/update-admission': { withAppLifecycle: async (_app: string, work: () => Promise<unknown>) => work() },
    '@/lib/pointer/identity-rename': { changePointerIdentity, IdentityRecoveryIncompleteError },
    '@/lib/pointer/identity-transition': { transitionPointerIdentity: async (_change: unknown, check: boolean) => (check ? 'ready' : 'changed') },
    '@/lib/infrastructure/deployer': { configurePointerForPlatform: async () => undefined },
    '@/lib/acme/storage': { tlsStorage: { getCert: async () => null } },
    '@/lib/identity/store': { invalidatePublicOidcState: async () => undefined },
    '@/lib/market/metadata': { listInstalledApps: async () => [] },
    '@/lib/dns-providers/config': {
      getByoDnsProviderConfig: async () => (connected
        ? { mode: 'byo-provider', provider: 'cloudflare', connectionId: 'conn-1', domain: 'a.test', targetIp: '192.0.2.10' } : null),
    },
    '@/lib/dns-providers/domain': domain,
    '@/lib/dns-providers/secrets': { readProviderToken: async () => 'provider-token' },
    // The provider's check as validation.ts answers it: it throws only for the name's form.
    '@/lib/dns-providers/validation': { validateDnsProvider: async (input: { domain: string; token: string; writeTest?: boolean }) => {
      assert.equal(input.token, 'provider-token');
      const name = domain.normalizeDomainInput(input.domain);
      box.provider.push(`${name}${input.writeTest === false ? '' : ' with a write'}`);
      const zone = zones?.find((candidate) => name === candidate || name.endsWith(`.${candidate}`));
      if (!zone) {
        return { ok: false, zone: null, domain: name,
          error: zones ? 'This token cannot access the DNS zone for that domain' : 'Cloudflare could not be reached' };
      }
      if (input.writeTest !== false) throw new Error('test: stopped at the provider step');
      return { ok: true, zone: { id: 'z', name: zone }, domain: name };
    } },
    'node:dns/promises': { default: { resolve4: async () => [] } },
  };
  const exports: { reconfigure?: (req: Record<string, unknown>, onEvent: (event: unknown) => void) => Promise<unknown> } = {};
  const require = createRequire(import.meta.url);
  runInNewContext(engineCode, {
    exports, URL, Error, console,
    process: { env: { IDENTITY_URL: 'https://id.a.test', CONTROL_EXTERNAL_URL: 'https://control.a.test', HOST_IP: '192.0.2.10' } },
    require(id: string) {
      if (id in modules) return modules[id];
      if (id.startsWith('node:')) return require(id);
      return {};
    },
  });
  return { box, reconfigure: exports.reconfigure! };
}

test('0.11 range review: a name the connected DNS provider cannot take is refused before anything moves', async () => {
  // An IDN top label, and top labels with digits: the box's own name check takes them, the provider does not.
  for (const name of ['home.xn--e1afmkfd.xn--p1ai', 'box.xn--fiqs8s', 'home.example.k8s']) {
    for (const tls of [undefined, 'auto', 'provider']) {
      const { box, reconfigure } = boxWithProvider();
      const refusal = await reconfigure({ domain: name, ...(tls ? { tls } : {}), resumable: true }, () => undefined)
        .then(() => null, (error: Error) => error);
      assert.ok(refusal, `${name} (tls ${tls}): refused`);
      assert.match(refusal.message, /did not start/, `${name} (tls ${tls}): ${refusal.message}`);
      assert.match(refusal.message, new RegExp(name.replace(/\./g, '\\.')), `${name} (tls ${tls}): the name is in the refusal`);
      assert.equal(box.journal, null, `${name} (tls ${tls}): no journal left`);
      assert.deepEqual(box.savedJournals, [], `${name} (tls ${tls}): nothing moved`);
      assert.equal(box.settings.domain, 'a.test');
      assert.deepEqual(box.provider, [], `${name} (tls ${tls}): the provider is not asked`);
    }
  }
  // A name the provider takes is not refused by the check: the change goes on to the provider's step.
  const { box, reconfigure } = boxWithProvider();
  await assert.rejects(reconfigure({ domain: 'home.example.org', resumable: true }, () => undefined), /stopped at the provider step/);
  assert.deepEqual(box.provider, ['home.example.org', 'home.example.org with a write'], 'asked first, then the full check in its step');
  // A self-signed certificate does not ask the provider: the same IDN name passes the check.
  const selfSigned = boxWithProvider();
  const outcome = await selfSigned.reconfigure({ domain: 'home.xn--e1afmkfd.xn--p1ai', tls: 'selfsigned', resumable: true }, () => undefined)
    .then(() => null, (error: Error) => error);
  assert.doesNotMatch(outcome?.message ?? '', /did not start/);
  assert.equal(selfSigned.box.savedJournals[0]?.newDomain, 'home.xn--e1afmkfd.xn--p1ai');
});

test('a name in a zone the connected DNS provider does not have, or one it cannot be asked about, is refused before anything moves', async () => {
  for (const [zones, reason] of [[['a.test'], /cannot access the DNS zone/], [null, /could not be reached/]] as const) {
    for (const tls of [undefined, 'provider']) {
      const { box, reconfigure } = boxWithProvider(zones && [...zones]);
      const refusal = await reconfigure({ domain: 'home.example.org', ...(tls ? { tls } : {}), resumable: true },
        (event) => { box.events.push(event as typeof box.events[number]); }).then(() => null, (error: Error) => error);
      assert.match(refusal?.message ?? '', /^The address change did not start\. .*home\.example\.org/);
      assert.match(refusal!.message, reason);
      assert.match(refusal!.message, /self-signed certificate.*another name/, 'the way out');
      assert.deepEqual(box.provider, ['home.example.org'], 'asked once, without writing a record there');
      assert.deepEqual([box.settings.domain, box.journal, box.savedJournals, box.requests, box.caddy], ['a.test', null, [], [], []]);
      assert.equal(box.events.at(-1)?.status, 'error', 'no step is left running');
    }
    // With a self-signed certificate the provider is not asked.
    const { box, reconfigure } = boxWithProvider(zones && [...zones]);
    await reconfigure({ domain: 'home.example.org', tls: 'selfsigned', resumable: true }, () => undefined).catch(() => undefined);
    assert.deepEqual([box.provider, box.settings.domain], [[], 'home.example.org']);
  }
});

test('asked for the DNS provider with none connected: the refusal says that, not that a provider cannot take the name', async () => {
  const { box, reconfigure } = boxWithProvider(['example.org'], { connected: false });
  const refusal = await reconfigure({ domain: 'home.example.org', tls: 'provider', resumable: true }, () => undefined)
    .then(() => null, (error: Error) => error);
  assert.match(refusal?.message ?? '', /^The address change did not start\. No DNS provider is connected/);
  assert.doesNotMatch(refusal!.message, /cannot take|another name/);
  assert.deepEqual([box.provider, box.settings.domain, box.journal], [[], 'a.test', null]);
});

test('an unfinished change is not refused up front: its provider step says the reason and how to finish it', async () => {
  const { box, reconfigure } = boxWithProvider(['a.test']);
  const settings = { domain: 'home.example.org', subdomains: { ...SUBDOMAINS } };
  box.settings = { ...box.settings, ...settings };
  box.journal = { oldDomain: 'a.test', oldSubdomains: { ...SUBDOMAINS }, newDomain: settings.domain, newSubdomains: settings.subdomains,
    oldIdentityOrigin: 'https://id.a.test', stage: 'apps', phase: 'applying', processStartedAt: 1 } as ReconfigureJournal;
  const error = await reconfigure({ domain: 'home.example.org', resumable: true }, () => undefined).then(() => null, (failure: Error) => failure);
  assert.deepEqual(box.provider, ['home.example.org with a write'], 'only the full check of its own step');
  assert.match(error?.message ?? '', /cannot access the DNS zone/);
  assert.doesNotMatch(error!.message, /did not start/);
  assert.match(error!.message, /same change again.*youeye domain set home\.example\.org --tls selfsigned/);
  assert.equal(box.journal?.stage, 'apps', 'left to finish');
});
