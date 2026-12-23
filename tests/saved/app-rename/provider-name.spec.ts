/**
 * A name the box takes but a connected DNS provider does not (lib/dns-providers/domain.ts `normalizeDomainInput`: a
 * top label of letters only). The change's TLS step asks the provider past the change's first stage, so such a name
 * must be refused before anything moves, not left as a change every run fails the same way. The engine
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

/** A box on a.test with a DNS provider connected for it; its provider step stops the test (`provider` counts the calls). */
function boxWithProvider() {
  const box = {
    settings: { domain: 'a.test', subdomains: { ...SUBDOMAINS }, site_name: 'Home' } as Record<string, unknown>,
    journal: null as ReconfigureJournal | null,
    savedJournals: [] as ReconfigureJournal[],
    provider: [] as string[],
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
      saveReconfigureRequest: async () => undefined,
      readReconfigureRequest: async () => null,
      clearReconfigureRequest: async () => undefined,
    },
    './recovery': { ...recovery, scheduleRenameRecovery: () => undefined },
    '@/lib/health/box-ready': { waitForBoxReady: async () => undefined, boxWaitingMessage: () => '', namesChangeProbes: {} },
    '@/lib/caddy/client': {
      getConfig: async () => ({}), setConfig: async () => undefined, setDomain: async () => undefined,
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
      getByoDnsProviderConfig: async () => ({ mode: 'byo-provider', provider: 'cloudflare', connectionId: 'conn-1', domain: 'a.test',
        targetIp: '192.0.2.10' }),
    },
    '@/lib/dns-providers/domain': domain,
    '@/lib/dns-providers/secrets': { readProviderToken: async () => 'provider-token' },
    // The provider's own check (validation.ts), then the test stops: a name it took is past the up-front check.
    '@/lib/dns-providers/validation': { validateDnsProvider: async (input: { domain: string }) => {
      box.provider.push(input.domain);
      domain.normalizeDomainInput(input.domain);
      throw new Error('test: stopped at the provider step');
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
  assert.deepEqual(box.provider, ['home.example.org']);
  // A self-signed certificate does not ask the provider: the same IDN name passes the check.
  const selfSigned = boxWithProvider();
  const outcome = await selfSigned.reconfigure({ domain: 'home.xn--e1afmkfd.xn--p1ai', tls: 'selfsigned', resumable: true }, () => undefined)
    .then(() => null, (error: Error) => error);
  assert.doesNotMatch(outcome?.message ?? '', /did not start/);
  assert.equal(selfSigned.box.savedJournals[0]?.newDomain, 'home.xn--e1afmkfd.xn--p1ai');
});
