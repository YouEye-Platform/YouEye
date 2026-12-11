import assert from 'node:assert/strict';
import test from 'node:test';

import {
  probeUIHealth,
  reconcilePostgresCredential,
  repairThenVerify,
  waitForPostgres,
} from '../src/lib/infrastructure/health-checks';

test('existing healthy infrastructure is verified without repair', async () => {
  let repairs = 0;
  const result = await repairThenVerify(
    'PostgreSQL',
    async () => true,
    async () => { repairs += 1; },
  );
  assert.equal(result, 'healthy');
  assert.equal(repairs, 0);
});

test('existing unhealthy infrastructure is repaired and re-probed', async () => {
  const stages: string[] = [];
  let repaired = false;
  const result = await repairThenVerify(
    'Pi-Hole',
    async (stage) => {
      stages.push(stage);
      return repaired;
    },
    async () => { repaired = true; },
  );
  assert.equal(result, 'repaired');
  assert.deepEqual(stages, ['initial', 'after-repair']);
});

test('reconciliation fails truthfully when repair does not restore health', async () => {
  await assert.rejects(
    repairThenVerify('PostgreSQL', async () => false, async () => {}),
    /PostgreSQL remained unhealthy after reconciliation repair/,
  );
});

test('PostgreSQL health proves the persisted credential over TCP', async () => {
  const calls: Array<{ command: string[]; environment?: Record<string, string> }> = [];
  const execute = async (
    _container: string,
    command: string[],
    options?: { environment?: Record<string, string> },
  ) => {
    calls.push({ command, environment: options?.environment });
    return { exitCode: 0, stdout: '1\n', stderr: '' };
  };

  assert.equal(await waitForPostgres('test-password', 'postgres', 100, execute), true);
  assert.deepEqual(calls[0]?.command.slice(0, 5), [
    '/usr/local/bin/psql', '-h', '127.0.0.1', '-U', 'youeye',
  ]);
  assert.equal(calls[0]?.environment?.PGPASSWORD, 'test-password');
});

test('PostgreSQL role repair keeps the credential out of command arguments', async () => {
  const calls: Array<{ command: string[]; environment?: Record<string, string> }> = [];
  const execute = async (
    _container: string,
    command: string[],
    options?: { environment?: Record<string, string> },
  ) => {
    calls.push({ command, environment: options?.environment });
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  await reconcilePostgresCredential('test-password', 'postgres', 100, execute);
  const call = calls[0];
  assert.ok(call);
  assert.doesNotMatch(call.command.join(' '), /test-password/);
  assert.match(call.command.at(-1) ?? '', /current_setting\('youeye\.bootstrap_password'\)/);
  assert.equal(call.environment?.PGOPTIONS, '-c youeye.bootstrap_password=dGVzdC1wYXNzd29yZA==');
});

test('the dashboard is healthy only when its health endpoint answers over the container network', async () => {
  const urls: string[] = [];
  let cancelled = 0;
  const fetcher = (status: number) => (async (url: string | URL | Request) => {
    urls.push(String(url));
    return { ok: status >= 200 && status < 300, status, body: { cancel: async () => { cancelled += 1; } } } as unknown as Response;
  }) as typeof fetch;
  const address = async () => '192.0.2.14';
  assert.equal(await probeUIHealth('youeye-ui', { address, fetcher: fetcher(200) }), true);
  assert.deepEqual(urls, ['http://192.0.2.14:3000/api/health']);
  assert.equal(cancelled, 1, 'the body is let go');
  assert.equal(await probeUIHealth('youeye-ui', { address, fetcher: fetcher(503) }), false);
  assert.equal(await probeUIHealth('youeye-ui', { address: async () => null, fetcher: fetcher(200) }), false);
  assert.equal(urls.length, 2, 'no address, no request');
  const refused = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
  assert.equal(await probeUIHealth('youeye-ui', { address, fetcher: refused }), false);
});
