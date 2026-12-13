import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSavedEnv, reapplySavedUIConfiguration, reapplySavedUIBridgeToken, reconcileExistingUI, reconcileUIBridgeFile, type ExistingUIOperations, type UIConfiguration } from '../src/lib/infrastructure/ui-configuration';

const saved = [
  'IDENTITY_URL=https://id.example.test', 'IDENTITY_INTERNAL_URL=http://localhost:3002',
  'IDENTITY_CLIENT_ID=existing-ui-client', 'IDENTITY_CLIENT_SECRET=existing-client-secret',
  'JWT_SECRET=existing-session-secret', 'DATABASE_URL=postgresql://owner:existing-db-secret@postgres:5432/youeye_ui',
  'UI_EXTERNAL_URL=https://example.test', 'NODE_ENV=production',
].join('\n');

test('a recreated UI reuses persistent database, OAuth client and session authority through normal configuration', async () => {
  let configured: UIConfiguration | undefined;
  assert.equal(await reapplySavedUIConfiguration(true, async value => { configured = value; }, async () => saved), 'applied');
  assert.deepEqual(configured, {
    identity_url: 'https://id.example.test', identity_internal_url: 'http://localhost:3002',
    client_id: 'existing-ui-client', client_secret: 'existing-client-secret',
    jwt_secret: 'existing-session-secret', database_url: 'postgresql://owner:existing-db-secret@postgres:5432/youeye_ui',
    domain: 'example.test', base_url: 'https://example.test',
  });
});

test('a configured appliance with missing persistent authority cannot be declared repaired', async () => {
  let applied = false;
  await assert.rejects(reapplySavedUIConfiguration(true, async () => { applied = true; }, async () => undefined),
    /Persistent UI configuration is unavailable/);
  assert.equal(applied, false);
});

test('a fresh appliance without saved configuration waits for normal setup', async () => {
  assert.equal(await reapplySavedUIConfiguration(false, async () => assert.fail('Unexpected configuration'), async () => undefined), 'none');
});

test('a pre-setup placeholder does not create client or session credentials', async () => {
  assert.equal(await reapplySavedUIConfiguration(false, async () => assert.fail('Unexpected configuration'), async () => '# pending setup\n'), 'none');
  await assert.rejects(reapplySavedUIConfiguration(true, async () => assert.fail('Unexpected configuration'), async () => '# pending setup\n'),
    /Persistent UI configuration is invalid/);
});

test('ambiguous, incomplete and invalid saved bindings fail before applying or revealing values', async () => {
  for (const text of [saved + '\nJWT_SECRET=private-value', saved.replace('JWT_SECRET=existing-session-secret', ''),
    saved.replace('https://example.test', 'file:///private-value'), saved.replace('postgresql:', 'file:')]) {
    await assert.rejects(reapplySavedUIConfiguration(true, async () => assert.fail('Unexpected configuration'), async () => text),
      error => error instanceof Error && error.message === 'Persistent UI configuration is invalid');
  }
});

// What Spine's TurnOffUISignIn leaves: the same file without the YouEye ID client.
const turnedOff = saved.split('\n').filter(line => !line.startsWith('IDENTITY_CLIENT_')).join('\n');

test('a dashboard turned off keeps its saved file as it is; only a whole file counts as turned off', async () => {
  assert.equal(await reapplySavedUIConfiguration(true, async () => assert.fail('A turned-off dashboard got sign-in back'),
    async () => turnedOff), 'turned-off');
  for (const text of [turnedOff.replace('JWT_SECRET=existing-session-secret', ''),
    turnedOff.replace(/DATABASE_URL=.*/, ''), turnedOff.replace('postgresql:', 'file:'),
    saved.replace('IDENTITY_CLIENT_ID=existing-ui-client', ''), saved.replace('IDENTITY_CLIENT_SECRET=existing-client-secret', '')]) {
    await assert.rejects(reapplySavedUIConfiguration(true, async () => assert.fail('Unexpected configuration'), async () => text),
      error => error instanceof Error && error.message === 'Persistent UI configuration is invalid');
  }
});

// What Spine writes whenever it rewrites the file (corepart Env.Render): every value in single quotes.
const spineRendered = (text: string) => text.split('\n').map(line => line.replace(/^([A-Z_]+)=(.*)$/, "$1='$2'")).join('\n') + '\n';

test('a saved file Spine rewrote (values in single quotes) reads the same: turned off, and applied as the bare values', async () => {
  assert.equal(await reapplySavedUIConfiguration(true, async () => assert.fail('A turned-off dashboard got sign-in back'),
    async () => spineRendered(turnedOff)), 'turned-off');
  let configured: UIConfiguration | undefined;
  assert.equal(await reapplySavedUIConfiguration(true, async value => { configured = value; },
    async () => `# YouEye UI Environment\nexport ${spineRendered(saved).replace('JWT_SECRET=', ' JWT_SECRET = ').replace("DATABASE_URL='", 'DATABASE_URL="').replace("youeye_ui'", 'youeye_ui"')}`), 'applied');
  assert.equal(configured?.identity_url, 'https://id.example.test');
  assert.equal(configured?.jwt_secret, 'existing-session-secret');
  assert.equal(configured?.database_url, 'postgresql://owner:existing-db-secret@postgres:5432/youeye_ui');
  assert.equal(configured?.domain, 'example.test');
  // A quote that does not close is not stripped: the URL is refused.
  await assert.rejects(reapplySavedUIConfiguration(true, async () => assert.fail('Unexpected configuration'),
    async () => turnedOff.replace('UI_EXTERNAL_URL=https://example.test', "UI_EXTERNAL_URL='https://example.test")),
  /Persistent UI configuration is invalid/);
});

function existingUI(signInConfigured: boolean, file: string | undefined, calls: string[]): ExistingUIOperations {
  return {
    setupCompleted: async () => true,
    signInConfigured: async () => signInConfigured,
    reapply: () => reapplySavedUIConfiguration(true, async () => { calls.push('apply'); }, async () => file),
    restoreBridge: async required => { calls.push(`bridge ${required}`); },
    verify: async () => { calls.push('verify'); return 'healthy'; },
    secure: async () => { calls.push('secure'); },
  };
}

test('Repair of an existing dashboard: on and configured, signed in again, turned off, and a broken saved file', async () => {
  const on: string[] = [];
  assert.equal(await reconcileExistingUI(existingUI(true, saved, on)), 'YouEye UI service and HTTP health verified');
  assert.deepEqual(on, ['bridge true', 'verify', 'secure']);

  const lost: string[] = [];
  assert.equal(await reconcileExistingUI(existingUI(false, saved, lost)), 'YouEye UI service and HTTP health verified');
  assert.deepEqual(lost, ['apply', 'bridge true', 'verify', 'secure']);

  const off: string[] = [];
  assert.equal(await reconcileExistingUI(existingUI(false, turnedOff, off)), 'YouEye UI turned off; service and HTTP health verified');
  assert.deepEqual(off, ['bridge true', 'verify', 'secure']);

  const broken: string[] = [];
  await assert.rejects(reconcileExistingUI(existingUI(false, '# pending setup\n', broken)), /Persistent UI configuration is invalid/);
  await assert.rejects(reconcileExistingUI(existingUI(false, undefined, broken)), /Persistent UI configuration is unavailable/);
  assert.deepEqual(broken, []);
});

test('a box before setup never reapplies, and a turned-off dashboard that needed recreating says so', async () => {
  const calls: string[] = [];
  assert.equal(await reconcileExistingUI({ ...existingUI(false, undefined, calls), setupCompleted: async () => false }),
    'YouEye UI service and HTTP health verified');
  assert.deepEqual(calls, ['bridge false', 'verify', 'secure']);
  assert.equal(await reconcileExistingUI({ ...existingUI(false, turnedOff, []), verify: async () => 'repaired' }),
    'YouEye UI turned off; its container repaired and HTTP health verified');
});

test('Repair step 5 runs the existing dashboard through reconcileExistingUI and a fresh one bootstraps only with nothing saved', async () => {
  const { readFileSync } = await import('node:fs');
  const deployer = readFileSync(new URL('../src/lib/infrastructure/deployer.ts', import.meta.url), 'utf8');
  const step = deployer.slice(deployer.indexOf("remit(5, 'running', 'Verifying YouEye UI service"), deployer.indexOf('// ─── Step 6: Pointer AI service'));
  assert.match(step, /remit\(5, 'success', await reconcileExistingUI\(/);
  assert.match(step, /failReconcile\(5, 'YouEye UI reconciliation failed', err\)/);
  assert.doesNotMatch(step, /reapplySavedUIConfiguration\(true[^]*?\);\n\s*await restoreUIBridgeAuthority/);
  assert.match(deployer, /if \(freshIdentity && restored === 'none'\) await bootstrapFreshUIEnvironment/);
});

test('failed normal Spine configuration remains a failed repair', async () => {
  await assert.rejects(reapplySavedUIConfiguration(true, async () => { throw new Error('Configuration unavailable'); }, async () => saved),
    /Configuration unavailable/);
});

test('recreation and lost finalization reapply the same persistent bridge identity and verify it', async () => {
  const observed: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await reapplySavedUIBridgeToken(true, async token => {
      observed.push(token); return token;
    }, async () => 'existing-bridge-authority\n'), true);
  }
  assert.deepEqual(observed, ['existing-bridge-authority', 'existing-bridge-authority']);
});

test('missing configured bridge authority fails; fresh setup does not manufacture one', async () => {
  const apply = async () => assert.fail('Unexpected bridge publication');
  await assert.rejects(reapplySavedUIBridgeToken(true, apply, async () => undefined), /authority is unavailable/);
  assert.equal(await reapplySavedUIBridgeToken(false, apply, async () => undefined), false);
});

test('invalid persisted bridge values fail before publication', async () => {
  for (const token of ['', ' \n', 'one\ntwo', 'one\0two']) {
    await assert.rejects(reapplySavedUIBridgeToken(true, async () => assert.fail('Unexpected publication'), async () => token),
      error => error instanceof Error && error.message === 'Persistent UI bridge authority is invalid');
  }
});

test('failed or mismatched bridge readback is a sanitized failed reconciliation', async () => {
  for (const apply of [async () => undefined, async () => 'other-authority', async () => {
    throw new Error('private-authority-must-not-appear');
  }]) {
    await assert.rejects(reapplySavedUIBridgeToken(true, apply, async () => 'existing-authority'),
      error => error instanceof Error && error.message === 'UI bridge authority reconciliation failed');
  }
});

test('repair verifies file authority and permissions before clearing the cached missing token', async () => {
  for (const initial of [undefined, { token: 'stale', mode: '600' }, { token: 'current', mode: '644' }]) {
    let current = initial; const events: string[] = [];
    assert.equal(await reconcileUIBridgeFile('current', async () => { events.push('read'); return current; },
      async () => { events.push('write'); current = { token: 'current', mode: '600' }; },
      async () => { events.push('restart'); }, async () => { events.push('prepare-parent'); }), 'current');
    assert.deepEqual(events, ['read', 'prepare-parent', 'write', 'read', 'restart']);
    events.length = 0;
    assert.equal(await reconcileUIBridgeFile('current', async () => { events.push('read'); return current; },
      async () => assert.fail('Already coherent'), async () => assert.fail('No restart required'),
      async () => assert.fail('No parent preparation required')), 'current');
    assert.deepEqual(events, ['read']);
  }
});

test('failed parent preparation leaves credentials unpublished and cannot activate UI authority', async () => {
  await assert.rejects(reconcileUIBridgeFile('current', async () => undefined,
    async () => assert.fail('No credential write after preparation failure'),
    async () => assert.fail('No activation after preparation failure'),
    async () => { throw Error('Directory preparation failed'); }), /Directory preparation failed/);
});

test('failed bridge file verification cannot activate the replacement authority', async () => {
  for (const value of [undefined, { token: 'other', mode: '600' }, { token: 'current', mode: '644' }]) {
    assert.equal(await reconcileUIBridgeFile('current', async () => value, async () => {},
      async () => assert.fail('Unverified authority cannot activate')), undefined);
  }
  await assert.rejects(reconcileUIBridgeFile('current', async () => undefined,
    async () => { throw Error('Write failed'); }, async () => assert.fail('No restart')), /Write failed/);
});

test('the saved dashboard file is read as Spine writes it everywhere the Control Panel reads it', async () => {
  assert.deepEqual(parseSavedEnv("# c\nexport A='x=1'\n B = \"y\" \nC=bare\nD='\nnoequals\n"),
    [['A', 'x=1'], ['B', 'y'], ['C', 'bare'], ['D', "'"]]);
  const { readFileSync } = await import('node:fs');
  for (const file of ['../src/lib/reconfigure/index.ts', '../src/app/api/identity/core-clients/route.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const reader = source.slice(source.indexOf("readFile('/var/lib/youeye/ui/.env'"), source.indexOf("readFile('/var/lib/youeye/ui/.env'") + 400);
    assert.match(reader, /parseSavedEnv\(content\)/, file);
  }
});
