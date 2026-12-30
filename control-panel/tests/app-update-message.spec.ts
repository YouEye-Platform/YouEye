import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as queue from '../src/lib/market/app-queue';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { completedMessage, resultFailureMessage } from '../src/lib/market/update-http';
import { loadSource } from './fixtures/update-provider-harness';

test('an update that had nothing to do says so instead of "Update complete"', () => {
  assert.equal(completedMessage({ unchanged: true, newVersion: '26.11.1' }), 'Already up to date (version 26.11.1): nothing was changed.');
  assert.equal(completedMessage({ unchanged: true }), 'Already up to date: nothing was changed.');
  assert.equal(completedMessage({ unchanged: true, newVersion: '0.7.0', releaseNumbering: true }), 'Already up to date (version 0.7): nothing was changed.');
  assert.equal(completedMessage({ unchanged: true, newVersion: '0.7.0' }), 'Already up to date (version 0.7.0): nothing was changed.');
  assert.equal(completedMessage({ newVersion: '26.11.2' }), "Update complete; the app's data was kept.");
  assert.equal(completedMessage({ unchanged: true, manifestUpdated: true, newVersion: '0.6.5' }),
    "Update complete (version 0.6.5): the Market's new manifest for the same package; nothing was downloaded or restarted.");
  assert.match(completedMessage({ sharedFolders: ['media'] }), /^Update complete; the app's data was kept\. Shared folders \(media\)/);
  // The updater marks both of its no-op returns, and only those.
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.equal(updater.match(/is already up to date/g)?.length, 2);
  // Both say a native app's version in YouEye's numbering in the final message too.
  assert.equal(updater.match(/migrationsRun: 0, unchanged: true,\s*\.\.\.\(installedApp\.type === 'native' \? \{ releaseNumbering: true as const \} : \{\}\) \}/g)?.length, 2);
});

test('an update that adds a shared folder says the app now uses it, before the in-place line', () => {
  assert.equal(completedMessage({ newVersion: '2.17.0', appName: 'Audiobookshelf', addedSharedFolders: ['media'] }),
    "Update complete; the app's data was kept. Audiobookshelf now uses the shared folder media.");
  assert.equal(completedMessage({ appName: 'Kavita', addedSharedFolders: ['books', 'downloads', 'media'] }),
    "Update complete; the app's data was kept. Kavita now uses the shared folders books, downloads and media.");
  assert.equal(completedMessage({ appName: 'Kavita', addedSharedFolders: ['books', 'media'] }),
    "Update complete; the app's data was kept. Kavita now uses the shared folders books and media.");
  // One it already used stays on the in-place line, after the new one.
  assert.equal(completedMessage({ appName: 'Audiobookshelf', addedSharedFolders: ['media'], sharedFolders: ['downloads'] }),
    "Update complete; the app's data was kept. Audiobookshelf now uses the shared folder media. Shared folders (downloads) are used in place and never rolled back.");
  // None added: the message is as before.
  assert.equal(completedMessage({ appName: 'Audiobookshelf', addedSharedFolders: [] }), "Update complete; the app's data was kept.");
  assert.equal(completedMessage({ appName: 'Audiobookshelf', sharedFolders: ['media'] }),
    "Update complete; the app's data was kept. Shared folders (media) are used in place and never rolled back.");
  // Never on an update that changed nothing.
  assert.equal(completedMessage({ unchanged: true, appName: 'Audiobookshelf', addedSharedFolders: ['media'] }), 'Already up to date: nothing was changed.');
  // Refusals of the storage check say what the update would have changed.
  assert.match(resultFailureMessage({ errorCode: 'unsupported-storage-topology-change' }, null),
    /^Update not possible in place: .*only add a shared folder.*Nothing was changed\.$/);
  assert.match(resultFailureMessage({ errorCode: 'shared-folder-path-in-use' }, null),
    /^Update not possible in place: the new version mounts a shared folder where the app already keeps other files\. Nothing was changed\.$/);
  assert.match(resultFailureMessage({ errorCode: 'shared-folder-unavailable' }, null),
    /^Update not started: a shared folder .* not connected\. Connect it and try again\. Nothing was changed\.$/);
});

test('a refused proxy address says why and what to do; the code alone still says what happened', () => {
  const error = "demo needs the exact address of YouEye's reverse proxy on its own network, and it could not be confirmed: the reverse proxy is not running. "
    + 'Check that the reverse proxy runs (Settings → System → Services), then try again. The app was not changed.';
  assert.equal(resultFailureMessage({ errorCode: 'proxy-address-unavailable', error }, null), error);
  assert.match(resultFailureMessage({ errorCode: 'proxy-address-unavailable' }, null), /^Update not started: the address of YouEye's reverse proxy/);
});

test('a stop that timed out names its container and says nothing was changed, even though the operation was rolled back', () => {
  const operation = { id: 'op', rolledBack: true };
  const refused = 'Update not started: app-immich-postgres did not stop in time. Nothing was changed.';
  assert.equal(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' }, operation), refused);
  // Anything else in `error` is not shown.
  assert.equal(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: 'Update recovery requires attention.', operationId: 'op' }, operation),
    'Update not started: a container of this app did not stop in time. Nothing was changed.');
  assert.match(resultFailureMessage({ errorCode: undefined, error: 'Health check failed', operationId: 'op' }, operation), /rolled back/);
  // Another operation's rollback is not this result's.
  assert.equal(resultFailureMessage({ errorCode: undefined, operationId: 'other' }, operation), 'Update failed. Check the operation status.');
  for (const code of ['postgres-runtime-change-excluded', 'sql-migration-own-database-unsupported', 'own-database-storage-undeclared']) {
    assert.match(resultFailureMessage({ errorCode: code }, null), /^Update not possible in place: .*Nothing was changed\.$/);
  }
  assert.match(resultFailureMessage({ errorCode: 'own-database-storage-undeclared' }, null), /own database does not keep its files in a declared volume/);
  assert.match(resultFailureMessage({ errorCode: 'postgres-runtime-change-excluded' }, null), /without declaring how to move its data/);
  assert.match(resultFailureMessage({ errorCode: 'database-move-unsupported' }, null), /^Update not possible in place: .*Nothing was changed\.$/);
  // A move refused once the new engine is known (before anything was emptied) says why, and that it was rolled back.
  const refusal = "The app's database uses the extension vchord, which the new version's PostgreSQL 18 does not have.";
  for (const errorCode of ['database-extension-missing', 'database-engine-downgrade']) {
    assert.equal(resultFailureMessage({ errorCode, error: refusal, operationId: 'op' }, { id: 'op', rolledBack: true }),
      `${refusal} The update was rolled back: the app runs its previous version, its database unchanged.`);
  }
  // Not rolled back (yet): never a claim that the database is unchanged.
  assert.doesNotMatch(resultFailureMessage({ errorCode: 'database-extension-missing', error: refusal, operationId: 'op' },
    { id: 'op', rolledBack: false, committed: false, recoveryRequired: true }), /database unchanged/);
  const source = readFileSync(new URL('../src/lib/market/update-http.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /own-postgres-update-unsupported|own-postgres-storage-undeclared/);
});

test('a recovery that failed is never reported as "Nothing was changed"', () => {
  const refused = 'Update not started: app-immich-postgres did not stop in time. Nothing was changed.';
  const required = /^The update failed and the app could not be brought back: it stays in maintenance .*youeye app recover/;
  // The updater's own code for it.
  assert.match(resultFailureMessage({ errorCode: 'recovery_required', error: 'Update recovery requires attention.', operationId: 'op' }, null), required);
  // The record says so, whatever the first failure was: the stop timed out, then recovery could not start the app.
  for (const operation of [
    { id: 'op', rolledBack: false, committed: false, recoveryRequired: true },
    { id: 'op', rolledBack: false, committed: false, recoveryRequired: false }, // still recovering: not rolled back either
  ]) {
    assert.match(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' }, operation), required);
    assert.doesNotMatch(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' }, operation), /Nothing was changed/);
  }
  // A verified rollback of the refused update keeps the "nothing was changed" message.
  assert.equal(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' },
    { id: 'op', rolledBack: true, committed: false, recoveryRequired: false }), refused);

  // The updater reports the failed recovery's code, not the first failure's, when the rollback is not verified.
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  const failure = updater.slice(updater.indexOf('const recoveryFailed ='), updater.indexOf('await stagedNativeArtifacts.cleanup()'));
  assert.match(failure, /const recoveryFailed = !!record && !committed && !record\.rollbackVerifiedAt;/);
  assert.ok(failure.indexOf(": recoveryFailed && !startsAgain ? 'recovery_required'") > 0
    && failure.indexOf(": recoveryFailed && !startsAgain ? 'recovery_required'") < failure.indexOf("'code' in error"), 'before the error\'s own code');
});

/** The real update handler over a stubbed updater: `operation` is what the app's update record says once it returned. */
function updateHandler(result: Record<string, unknown>, operation: Record<string, unknown> | null, events: Record<string, unknown>[] = [],
  before: (config: any) => unknown = () => {}) {
  let returned = false;
  // Updates take their turn in the real app queue, in a fresh folder for each handler.
  queue.resetAppQueueForTests();
  queue.configureAppQueue({
    directory: join(mkdtempSync(join(tmpdir(), 'youeye-update-message-')), 'app-queue'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (work) => work(), retryMs: 10,
  });
  const stubs: Record<string, unknown> = {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({}) },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/installed-apps': { getInstalledApp: async () => ({ appId: 'immich' }) },
    '@/lib/market/updater': { updateMarketApp: async (config: unknown, onEvent: (event: unknown) => void) => {
      for (const event of events) onEvent(event);
      returned = true;
      await before(config);
      return result;
    } },
    // Nothing is pending before the update; afterwards the record is the update's own.
    '@/lib/market/update-operations': { getAppUpdateOperation: () => returned ? operation : null },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => unknown) => work() },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/market/app-queue': queue,
  };
  const http = loadSource('lib/market/update-http.ts', name => stubs[name] ?? {});
  http.registerUpdateJobs();
  void queue.startAppQueue();
  const request = () => ({ headers: new Headers(), json: async () => ({ appId: 'immich' }) });
  return {
    run: (context: unknown) => http.runUpdateJob({ id: 'job', appId: 'immich', kind: 'update', request: {} }, context),
    queued: (origin: 'user' | 'background') => http.runQueuedUpdate({ appId: 'immich' }, origin),
    json: async () => {
      returned = false;
      // A JSON caller gets the job at once (202); the answer it would have had is the job's result.
      const accepted = await http.handleMarketUpdate(request(), 'immich', 'json');
      assert.equal(accepted.status, 202);
      const outcome = await queue.waitForAppJob((await accepted.json()).job.id);
      const answer = outcome.result?.extra?.json as { status: number; body: Record<string, any> };
      return { status: answer.status, body: answer.body };
    },
    stream: async () => {
      returned = false;
      const text: string = await (await http.handleMarketUpdate(request())).text();
      return text.trim().split('\n\n').map(event => JSON.parse(event.slice(event.indexOf('data: ') + 6)));
    },
  };
}

test('the update API tells the owner that recovery is required: an uncommitted, unverified update is pending, and says so', async () => {
  const required = /^The update failed and the app could not be brought back: it stays in maintenance .*youeye app recover/;
  const failed = { success: false, errorCode: 'recovery_required', error: 'Update recovery requires attention.', operationId: 'op' };
  const error = console.error;
  console.error = () => {};
  try {
    for (const operation of [
      { id: 'op', pending: true, committed: false, rolledBack: false, recoveryRequired: true, reopened: false },
      { id: 'op', pending: true, committed: false, rolledBack: false, recoveryRequired: false, reopened: false }, // still recovering
    ]) {
      // Whatever failed first: here the updater's own code, and a stop timeout whose recovery then failed.
      for (const result of [failed, { ...failed, errorCode: 'writer-stop-timeout', error: 'Update not started: app-immich did not stop in time. Nothing was changed.' }]) {
        const handler = updateHandler(result, operation);
        const answer = await handler.json();
        assert.equal(answer.status, 409);
        assert.equal(answer.body.status, 'pending');
        assert.equal(answer.body.code, 'recovery_required');
        assert.match(answer.body.message, required);
        const events = await handler.stream();
        assert.equal(events.at(-1).stage, 'pending');
        assert.equal(events.at(-1).code, 'recovery_required');
        assert.match(events.at(-1).message, required);
      }
    }

    // The other pending states keep their own words.
    const pendingStates: Array<[Record<string, unknown>, RegExp]> = [
      // Rolled back, its recovery points not removed yet.
      [{ id: 'op', pending: true, committed: false, rolledBack: true, reopened: false }, /^Update pending\. Check its status or retry recovery \(youeye app recover immich\)\.$/],
      [{ id: 'op', pending: true, committed: true, rolledBack: false, reopened: false }, /^The new version is installed, but the app is still in maintenance/],
      [{ id: 'op', pending: true, committed: true, rolledBack: false, reopened: true }, /^The new version is installed and the app is open; removing/],
    ];
    for (const [operation, message] of pendingStates) {
      const handler = updateHandler({ ...failed, errorCode: 'committed-reopen-pending' }, operation);
      const answer = await handler.json();
      assert.deepEqual([answer.status, answer.body.status, answer.body.code], [409, 'pending', 'operation_pending']);
      assert.match(answer.body.message, message);
      const last = (await handler.stream()).at(-1);
      assert.equal(last.stage, 'pending');
      assert.equal(last.code, undefined);
      assert.match(last.message, message);
    }

    // A verified rollback with nothing left to do is a plain failure.
    const rolledBack = updateHandler({ success: false, error: 'Health check failed', operationId: 'op' },
      { id: 'op', pending: false, committed: false, rolledBack: true });
    const answer = await rolledBack.json();
    assert.equal(answer.status, 500);
    assert.match(answer.body.message, /rolled back/);
    assert.equal((await rolledBack.stream()).at(-1).stage, 'failed');
  } finally {
    console.error = error;
  }
});

test('the update stream shows the database move and the download as they are, and every other step as a generic text', async () => {
  const handler = updateHandler({ success: true, previousVersion: '3.4.2', newVersion: '3.4.2.3', operationId: 'op' }, null, [
    { step: 2, totalSteps: 10, status: 'running', message: 'Downloading the new version of Immich (server)... 45%', shown: true },
    { step: 4, totalSteps: 10, status: 'running', message: 'Rebuilding app-immich-postgres with ghcr.io/example/postgres@sha256:abc...' },
    { step: 4, totalSteps: 10, status: 'running', message: 'Moving the database to PostgreSQL 18: saving the database...', shown: true },
    { step: 4, totalSteps: 10, status: 'error', message: 'pg_dump: error: connection to /var/run/postgresql failed: password=secret' },
    { step: 4, totalSteps: 10, status: 'success', message: 'Moved the database from PostgreSQL 16 to PostgreSQL 18', shown: true },
  ]);
  const events = (await handler.stream()).filter((event: { stage: string }) => event.stage === 'rebuilding');
  assert.deepEqual(events.map((event: { message: string; progress: number }) => [event.message, event.progress]), [
    ['Downloading the new version of Immich (server)... 45%', 20],
    ['Updating application...', 40],
    ['Moving the database to PostgreSQL 18: saving the database...', 40],
    ['Updating application...', 40],
    ['Moved the database from PostgreSQL 16 to PostgreSQL 18', 40],
  ]);
});

test('the updater marks only its fixed texts as shown: the database move\'s stages and result, the download', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  const shown = [...updater.matchAll(/emitShown\(onEvent, step, totalSteps, '\w+', `([^`]*)`\)/g)].map((match) => match[1]);
  assert.deepEqual(shown, [
    'Downloading ${what}...', 'Downloading ${what}... ${progress}', 'Downloaded ${what}',
    'Moving the database to ${engine}: ${DATABASE_MOVE_STAGE_LABELS[stage]}...',
    'Moved the database from PostgreSQL ${majors.from} to PostgreSQL ${majors.to}',
  ]);
  assert.equal(updater.match(/emitShown\(/g)?.length, shown.length + 1, 'plus its definition');
});

test('an update whose app did not answer in time says it is updated and still starting, in its stream and its JSON answer', async () => {
  const text = "Update complete; the app's data was kept. Paperless-ngx is still starting; it opens once it is ready.";
  assert.equal(completedMessage({ appName: 'Paperless-ngx', stillStarting: true }), text);
  const result = { success: true, previousVersion: '1.0.0', newVersion: '1.1.0', operationId: 'op', appName: 'Paperless-ngx' };
  const slow = updateHandler({ ...result, stillStarting: true }, null);
  const last = (await slow.stream()).at(-1);
  assert.deepEqual([last.stage, last.message, last.stillStarting], ['completed', text, true]);
  assert.equal(last.finished, "Update complete; the app's data was kept.", 'the rest of it, for a screen that says "still starting" itself');
  const answer = await slow.json();
  assert.deepEqual([answer.status, answer.body.status, answer.body.message, answer.body.still_starting], [200, 'success', text, true]);
  const quick = updateHandler(result, null);
  assert.equal((await quick.stream()).at(-1).stillStarting, undefined);
  // What the update did to the app's folders is never lost to that line.
  const folders = (await updateHandler({ ...result, addedSharedFolders: ['media'], stillStarting: true }, null).stream()).at(-1);
  assert.equal(folders.finished, "Update complete; the app's data was kept. Paperless-ngx now uses the shared folder media.");
  assert.equal(folders.message, `${folders.finished} Paperless-ngx is still starting; it opens once it is ready.`);
});

test('a Control Panel that restarts while a finished update waits for its app leaves the update done', async () => {
  const result = { success: true, previousVersion: '1.0.0', newVersion: '1.1.0', operationId: 'op' };
  const ends = async (operation: Record<string, unknown> | null) => {
    const recorded: unknown[] = [];
    const handler = updateHandler(result, operation, [], (config) => { config.onFinished(result); });
    await handler.run({ emit() {}, onCancel() {}, releaseHold: (end: unknown) => { recorded.push(end); } });
    return recorded;
  };
  assert.deepEqual(await ends(null), [{ state: 'done', message: "Update complete; the app's data was kept.", operationId: 'op' }]);
  // Its operation still has something to finish: the restart is that operation's recovery, not a finished update.
  assert.deepEqual(await ends({ id: 'op', pending: true, committed: true, rolledBack: false, reopened: true }), []);
});

test('a background update\'s caller gets the result once the update is finished, before the job waits for the app', async () => {
  const result = { success: true, previousVersion: '1.0.0', newVersion: '1.1.0', operationId: 'op' };
  let answers: (value: unknown) => void = () => {};
  const wait = new Promise((resolve) => { answers = resolve; });
  const handler = updateHandler(result, null, [], (config) => { config.onFinished(result); return wait; });
  assert.deepEqual(await handler.queued('background'), result);
  assert.equal(queue.listAppJobs().find((job) => job.appId === 'immich')?.state, 'running', 'the app still starts');
  answers(undefined);
  await queue.appQueueIdle();
  // A person's caller watches: it gets the result when the app answers.
  const watched = updateHandler({ ...result, stillStarting: true }, null, [], (config) => { config.onFinished(result); });
  assert.equal((await watched.queued('user')).stillStarting, true);
  // An update that ends without that step (refused, rolled back) is returned as it ended.
  const failed = { success: false, errorCode: 'image-download-failed' };
  assert.deepEqual(await updateHandler(failed, null).queued('background'), failed);
});

test('each update stage sends its own name and fixed words, once, and never the provider\'s text', async () => {
  const stages = ['download', 'stopping', 'restore-point', 'new-image', 'starting', 'health-check', 'done', 'answering'];
  const texts: Record<string, string> = { download: 'Downloading the new version', stopping: 'Stopping the app',
    'restore-point': 'Making a restore point', 'new-image': 'Putting the new version in place', starting: 'Starting the app',
    'health-check': 'Checking that the app works', done: 'Finishing', answering: 'Waiting for the app to be ready' };
  const secret = 'pg_dump: error: password=secret at /var/lib/incus/storage-pools/default';
  const events: Record<string, unknown>[] = [];
  stages.forEach((stage, index) => {
    events.push({ step: index + 1, totalSteps: 8, status: 'running', message: texts[stage], updateStage: stage });
    events.push({ step: index + 1, totalSteps: 8, status: 'running', message: `${secret} (${stage})` });
  });
  const handler = updateHandler({ success: true, previousVersion: '1.0.0', newVersion: '1.1.0', operationId: 'op' }, null, events);
  const frames = (await handler.stream()).filter((event: { stage: string }) => event.stage === 'rebuilding');
  // Every frame names the stage it is in; the provider's own words in between repeat the stage's, never their own.
  assert.equal(frames.length, events.length);
  for (const frame of frames) assert.doesNotMatch(JSON.stringify(frame), /secret|pg_dump|storage-pools/);
  const changes = frames.filter((frame: { updateStage: string }, index: number) => index === 0 || frames[index - 1].updateStage !== frame.updateStage);
  assert.deepEqual(changes.map((frame: { updateStage: string; message: string }) => [frame.updateStage, frame.message]),
    stages.map((stage) => [stage, texts[stage]]));
  assert.ok(frames.every((frame: { shown?: boolean }) => frame.shown === undefined), 'a stage is translated by its name, not shown as it is');
  const progress = changes.map((frame: { progress: number }) => frame.progress);
  assert.deepEqual([...progress].sort((a, b) => a - b), progress, 'the percent only goes up');
  const last = (await handler.stream()).at(-1);
  assert.equal(last.stage, 'completed');
  assert.match(last.message, /the app's data was kept/);
});

test('the updater says each of its stages, in order, and the transaction says when it stops the app and makes the restore point', () => {
  const stages = readFileSync(new URL('../src/lib/market/update-stages.ts', import.meta.url), 'utf8');
  assert.match(stages, /APP_UPDATE_STAGES = \['download', 'stopping', 'restore-point', 'new-image', 'starting', 'health-check', 'done', 'answering'\] as const/);
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  for (const stage of ['download', 'new-image', 'starting', 'health-check', 'done']) assert.match(updater, new RegExp(`stage\\('${stage}', step, totalSteps\\)`));
  assert.match(updater, /\(phase\) => stage\(phase, step, totalSteps\)\);\n\s+if \(result\.success\) stage\('done', step, totalSteps\);/);
  // A stage that was passed is never said again (several containers start and are checked in turn).
  assert.match(updater, /if \(index <= reached\) return;/);
  const transaction = readFileSync(new URL('../src/lib/market/update-transaction.ts', import.meta.url), 'utf8');
  const prepare = transaction.slice(transaction.indexOf('async prepare('));
  assert.ok(prepare.indexOf("onPhase?.('stopping')") < prepare.indexOf("onPhase?.('restore-point')"));
});

test('a command on the database that did not finish in time is named, with what happened to the app', () => {
  const error = 'App PostgreSQL checkpoint: database-command-timeout (pg_dump did not finish within 1800 s)';
  assert.equal(resultFailureMessage({ error, operationId: 'op' }, { id: 'op', rolledBack: true }),
    "The box was too busy: pg_dump on the app's database did not finish within 1800 seconds. "
    + 'The update was rolled back: the app runs its previous version. Try again later.');
  assert.equal(resultFailureMessage({ error }, null),
    "The box was too busy: pg_dump on the app's database did not finish within 1800 seconds. The update was not started. Try again later.");
});

test('an update rolled back by a failed job says which, with the job\'s own line for people', () => {
  const operation = { id: 'op', rolledBack: true };
  const say = (error: string) => resultFailureMessage({ errorCode: 'app-job-failed', error, operationId: 'op' }, operation);
  assert.equal(say('The job migrate failed: The database is too old'),
    'The job migrate failed: The database is too old. The update was rolled back: the app runs its previous version.');
  assert.equal(say('The job migrate failed: Too old!'), 'The job migrate failed: Too old! The update was rolled back: the app runs its previous version.');
  assert.equal(say('The job migrate failed'), 'The job migrate failed. The update was rolled back: the app runs its previous version.');
  // Any other text of such an error, and one whose rollback is not verified, is not shown.
  assert.equal(say('exit 1: made-up-secret'), resultFailureMessage({ errorCode: undefined, operationId: 'op' }, operation));
  assert.doesNotMatch(resultFailureMessage({ errorCode: 'app-job-failed', error: 'The job migrate failed: x', operationId: 'op' }, { id: 'op', rolledBack: false }), /rolled back/);
  // The updater gives the event and its result this sentence only; the output stays in the detail, which no stream carries.
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(updater, /message: jobFailedMessage\(job\.name, error instanceof AppJobError \? error\.personMessage : undefined\)/);
  assert.match(updater, /: error instanceof AppJobError \? jobFailedMessage\(error\.job, error\.personMessage\)/);
});

test('an update whose old container the box still held says to restart the box; any other failure keeps its text', () => {
  const operation = { id: 'op', rolledBack: true };
  const busy = resultFailureMessage({ errorCode: 'runtime-busy', error: 'dataset is busy at /made/up/path', operationId: 'op' }, operation);
  assert.match(busy, /rolled back: the app runs its previous version\. .*still in use on the box\. Restart the box, then update the app again\.$/);
  assert.doesNotMatch(busy, /made\/up/);
  const other = resultFailureMessage({ errorCode: undefined, error: 'Rebuild failed', operationId: 'op' }, operation);
  assert.doesNotMatch(other, /Restart the box/);
});

test('an update that changed nothing and whose app is started again in the background says so, with its own reason', () => {
  const operation = { id: 'op', rolledBack: false, committed: false, recoveryRequired: true, recovering: true };
  const again = 'The app is not back yet: YouEye starts it again by itself within a few minutes.';
  const refused = 'Update not started: app-wiki did not stop in time. Nothing was changed.';
  assert.equal(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' }, operation), `${refused} ${again}`);
  assert.equal(resultFailureMessage({ error: 'secret detail', operationId: 'op' }, operation), `Update not started. Nothing was changed. ${again}`);
  // The tries ended without it: the owner has to act.
  assert.match(resultFailureMessage({ errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' }, { ...operation, recovering: false }), /stays in maintenance/);
});

test('youeye app update says that too, in its stream and its answer, and sends nobody to a recovery that already runs', async () => {
  const refused = 'Update not started: app-wiki did not stop in time. Nothing was changed.';
  const again = `${refused} The app is not back yet: YouEye starts it again by itself within a few minutes.`;
  const result = { success: false, errorCode: 'writer-stop-timeout', error: refused, operationId: 'op' };
  const operation = { id: 'op', pending: true, committed: false, rolledBack: false, recoveryRequired: true, recovering: true };
  const error = console.error;
  console.error = () => {};
  try {
    const handler = updateHandler(result, operation);
    const answer = await handler.json();
    assert.deepEqual([answer.status, answer.body.status, answer.body.code, answer.body.message], [409, 'pending', 'operation_pending', again]);
    const last = (await handler.stream()).at(-1);
    assert.deepEqual([last.stage, last.code, last.message], ['pending', undefined, again]);
    // The tries ended without it, the recovery itself failed, or the operation is another update's: the owner has to act.
    for (const [ended, record] of [[result, { ...operation, recovering: false }], [{ ...result, errorCode: 'recovery_required' }, operation],
      [result, { ...operation, id: 'another' }]]) {
      const required = updateHandler(ended, record);
      const body = (await required.json()).body;
      assert.deepEqual([body.status, body.code], ['pending', 'recovery_required']);
      assert.match(body.message, /youeye app recover immich/);
      assert.equal((await required.stream()).at(-1).code, 'recovery_required');
    }
  } finally {
    console.error = error;
  }
});
