import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {changePointerIdentity, IdentityRecoveryIncompleteError} from '../src/lib/pointer/identity-rename';

const require = createRequire(import.meta.url);
const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const code = ts.transpileModule(readFileSync(path.join(root, 'src/lib/reconfigure/index.ts'), 'utf8'), {compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
}}).outputText;
const recovery = {
  journalRestorable() {return false;},
  renameChangeRunning() {return false;},
  renameRecoverySettled() {},
  resumeAllowed() {return true;},
  RenameRestorePendingError: class extends Error {},
  RenameRunningError: class extends Error {},
  RenameUnfinishedError: class extends Error {},
  scheduleRenameRecovery() {assert.fail('No recovery is scheduled when nothing moved');},
};

test('actual reconfigure rejects occupied Pointer identity before configuration, journal or route writes', async () => {
  const events: string[] = [];
  let held = false;
  const writes = () => assert.fail('No mutation is permitted before the identity guard');
  const exports: {reconfigure?: (input: unknown, report: (event: unknown) => void) => Promise<unknown>} = {};
  runInNewContext(code, {exports, URL, process: {env: {
    IDENTITY_URL: 'https://id.first.test', CONTROL_EXTERNAL_URL: 'https://control.first.test',
  }}, console, require(id: string) {
    if (id === '@/lib/settings') return {settingsService: {
      async getRaw() {return {domain: 'first.test', subdomains: {identity: 'id', control: 'control'}};}, setRaw: writes,
    }};
    if (id === './journal') return {
      processStartTime: 1, async readReconfigureJournal() {return null;}, saveReconfigureJournal: writes,
      clearReconfigureJournal: writes, saveReconfigureRequest: writes, clearReconfigureRequest: writes,
      async readReconfigureRequest() {return null;},
    };
    if (id === './recovery') return recovery;
    if (id === '@/lib/health/box-ready') return {
      async waitForBoxReady() {events.push('ready');}, boxWaitingMessage() {return '';},
    };
    if (id === '@/lib/market/metadata') return {async listInstalledApps() {return [];}, saveInstallMetadata: writes};
    if (id === '@/lib/identity/config') return {identityConfigFromSettings(raw: any) {
      return {externalUrl: 'https://' + raw.subdomains.identity + '.' + raw.domain};
    }};
    if (id === '@/lib/market/update-admission') return {async withAppLifecycle(app: string, work: () => Promise<unknown>) {
      assert.equal(app, 'pointer'); events.push('admission'); held=true;
      try {return await work();} finally {held=false; events.push('release');}
    }};
    if (id === '@/lib/pointer/identity-rename') return {changePointerIdentity, IdentityRecoveryIncompleteError};
    if (id === '@/lib/pointer/identity-transition') return {async transitionPointerIdentity(change: any, check: boolean) {
      assert.ok(held); assert.equal(check, true);
      assert.equal(change.oldIssuer, 'https://id.first.test'); assert.equal(change.newIssuer, 'https://id.next.test');
      events.push('guard'); throw Error('Destination actor domain occupied');
    }};
    if (id === '@/lib/identity/store') return {invalidatePublicOidcState: writes};
    if (id === '@/lib/dns-providers/config') return {async getByoDnsProviderConfig() {return null;}};
    if (id === '@/lib/caddy/client') return {setDomain: writes, setConfig: writes, ensureIdentityRoute: writes};
    if (id === 'node:dns/promises') return {default: {async resolve4() {return [];}}};
    if (id.startsWith('node:')) return require(id);
    return {};
  }});
  await assert.rejects(exports.reconfigure!({domain: 'next.test'}, () => {}), /Destination actor domain occupied/);
  assert.deepEqual(events, ['ready', 'admission', 'guard', 'release']);
});

test('a box that does not finish starting: refused with 409 box_starting before the lock, journal or any setting', async () => {
  const {BoxPartStoppedError, BoxStartingError} = await import('../src/lib/health/box-ready');
  const events: string[] = [];
  const writes = () => assert.fail('Nothing is written on a box still starting');
  const exports: {
    reconfigure?: (input: unknown, report: (event: unknown) => void) => Promise<unknown>;
    reconfigureErrorEvent?: (error: unknown) => {error: string; code?: string; httpStatus?: number; parts?: string[]; status?: unknown};
  } = {};
  // This realm's Error: the refusal is made here, and the engine tells it apart with instanceof.
  runInNewContext(code, {exports, URL, Error, process: {env: {}}, console, require(id: string) {
    if (id === '@/lib/settings') return {settingsService: {
      async getRaw() {return {domain: 'first.test', subdomains: {identity: 'id', control: 'control'}};}, setRaw: writes,
    }};
    if (id === '@/lib/identity/config') return {identityConfigFromSettings(raw: {domain: string; subdomains: {identity: string}}) {
      return {externalUrl: 'https://' + raw.subdomains.identity + '.' + raw.domain};
    }};
    if (id === './journal') return {
      processStartTime: 1, async readReconfigureJournal() {return null;}, saveReconfigureJournal: writes, clearReconfigureJournal: writes,
      saveReconfigureRequest: writes, clearReconfigureRequest: writes, readReconfigureRequest: writes,
    };
    if (id === './recovery') return recovery;
    if (id === '@/lib/health/box-ready') return {
      async waitForBoxReady(options: {onWaiting: (parts: string[]) => void}) {
        options.onWaiting(['pointer']);
        throw new BoxStartingError(['pointer']);
      },
      boxWaitingMessage(parts: string[]) {return `waiting for ${parts.join(', ')}`;},
    };
    if (id === '@/lib/market/update-admission') return {async withAppLifecycle() {assert.fail('The lock is not taken');}};
    if (id === '@/lib/caddy/client') return {setDomain: writes, setConfig: writes, ensureIdentityRoute: writes};
    if (id.startsWith('node:')) return require(id);
    return {};
  }});
  const error = await exports.reconfigure!({domain: 'next.test'}, (event) => events.push(JSON.stringify(event))).then(
    () => assert.fail('expected a refusal'), (caught: unknown) => caught);
  assert.deepEqual(events, [JSON.stringify({step: 'ready', status: 'running', message: 'waiting for pointer'})]);
  assert.deepEqual({...exports.reconfigureErrorEvent!(error)}, {
    error: (error as Error).message, code: 'box_starting', httpStatus: 409, parts: ['pointer'],
  });
  // A stopped part (Pi-hole) is its own refusal, naming it for Settings.
  const stopped = new BoxPartStoppedError(['pihole']);
  assert.deepEqual({...exports.reconfigureErrorEvent!(stopped)}, {
    error: stopped.message, code: 'box_part_stopped', httpStatus: 409, parts: ['pihole'],
  });
  // Progress events carry `status` as a string, and the CLI decodes every event into one shape: a number there drops
  // the error event and its reason.
  assert.equal(exports.reconfigureErrorEvent!(error).status, undefined);
  assert.match((error as Error).message, /^The box is still starting\. Try again in a minute\./);
});
