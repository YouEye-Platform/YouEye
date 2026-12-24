import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return path.endsWith(".tsx") ? englishInterfaceSource(readFileSync(join(root, path), "utf8")) : readFileSync(join(root, path), "utf8");
}

test('app detail keeps its one action in the header and install progress right under it', () => {
  const detail = read('src/app/market/[appId]/page.tsx');

  // The action (Install, or Open + Manage in Settings) sits in the header; while this app installs, progress replaces it.
  assert.match(detail, /const action = thisInstall \|\| otherInstall \? null : isInstalled \?/);
  assert.match(detail, /\{action && <div className="flex shrink-0/);
  assert.match(detail, /\{thisInstall && \(\s*<section aria-live="polite"/);
  assert.match(detail, /Installing \{(?:app\.name|String\(app\.name\))\}/);
  assert.match(detail, />Open<ExternalLink \/>/);
  assert.match(detail, /const additions = /);   // what installing it adds to this server
});

test('completed install history does not hide reinstall after uninstall', () => {
  const detail = read('src/app/market/[appId]/page.tsx');

  // A finished, successful install is never replayed when the page opens (the app's status says it is installed),
  // so an old success cannot hide Install after an uninstall; a failed one stays so its reason can be read.
  assert.match(detail, /if \(data\.done && !data\.error\) return;/);
  assert.match(detail, /\/api\/market\/status\?app=/);
  assert.match(detail, /const isInstalled = \(status\?\.status \?\? 'not-installed'\) !== 'not-installed';/);
});

test('install progress remains scoped to the current app across navigation and async polling', () => {
  const detail = read('src/app/market/[appId]/page.tsx');

  assert.match(detail, /setInstallOperationAppId\(null\)/);
  assert.match(detail, /data\.appId !== expectedAppId \|\| expectedAppId !== appId/);
  assert.match(detail, /data\.appId !== appId/);
  assert.match(detail, /return \(\) => \{ active = false; \}/);
  assert.match(detail, /installOperationAppId === appId && installEvents\.length > 0/);
  assert.match(detail, /!!installError \|\| latestInstallEvent\?\.status === 'error'/);
  assert.match(detail, /message: ['"]Preparing installation\.\.\.['"]/);
  assert.match(detail, /if \(data\.events\?\.length\) setInstallEvents\(data\.events\)/);
  assert.match(detail, /const installFailed = installOperationAppId === appId && installDone/);
});

test('install dialog submits an immediate manifest-defaulted account-login choice', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  const types = read('src/lib/market/types.ts');
  const engine = read('src/lib/market/engine.ts');

  // The YouEye ID sign-in row starts at the manifest's default and is locked where the manifest decides;
  // since 0.6.19 it shows only for apps with their own login, and "Only <site> users" is the gate.
  assert.match(dialog, /useState\(\(\) => defaultAccountLogin\(app\)\)/);
  assert.match(dialog, /const accountLoginLocked = app\.supportsSSO \|\| loginIntegration\?\.required;/);
  assert.match(dialog, /appHasOwnLogin && row\('account', accountLoginLabel, accountLoginHint, protectWithAccountLogin, \(\) => toggleAccountLogin\(\), !!accountLoginLocked\)/);
  assert.match(dialog, /Sign in with YouEye ID/);
  assert.match(dialog, /installAccessFields\(gateApp\(app, youeyeSignInOnly\), \{ onlyUsers, youEyeSignIn: protectWithAccountLogin, existing: existingAccess \}\)/);
  assert.match(dialog, /type="submit"/);
  assert.match(types, /protectWithAccountLogin\?: boolean/);
  // The record's gate flag: apps with their own login keep the old optional flag; the others follow the switch.
  assert.match(engine, /const hasOwnAccountLogin = ssoEnabled \|\| nativeIdentityIntegrationPlanned/);
  assert.match(engine, /: !installWantsPublicAccess\(manifest, config\);/);
  assert.match(engine, /resolveForwardAuth\(\s*manifest,\s*hasOwnAccountLogin,\s*forwardAuthChoice/s);
});

test('market browse keeps other markets\' copies reachable', () => {
  const market = read('src/app/market/page.tsx');
  const parts = read('src/components/market/market-parts.tsx');

  // One card per app id (the official one first); apps added by address are all listed under their own chip, and a
  // card for another market's copy links to it with its source.
  assert.match(market, /const added = apps\.filter\(\(app\) => app\.sourceId\?\.startsWith\('direct:'\) \|\| app\.sourceId\?\.startsWith\('file:'\)\)/);
  assert.match(market, /key=\{`\$\{app\.id\}-\$\{app\.sourceId \?\? ''\}`\}/);
  assert.match(parts, /\?source=\$\{encodeURIComponent\(app\.sourceId\)\}/);
  // The detail page names the other markets that have the app.
  assert.match(read('src/app/market/[appId]/page.tsx'), /variants\.map\(\(variant\) =>/);
});

test('an install or update that waits its turn says after which app, with Cancel, on the app page and the cards', () => {
  const detail = read('src/app/market/[appId]/page.tsx');
  const rows = read('src/components/market/market-rows.tsx');
  const queue = read('src/components/market/app-queue-status.tsx');
  const queueRoute = read('src/app/api/market/queue/[id]/route.ts');

  // One shared look at the queue for every screen; a page opened later sees the same jobs.
  assert.match(queue, /fetch\('\/api\/market\/queue', \{ cache: 'no-store' \}\)/);
  assert.match(queue, /authenticatedFetch\(`\/api\/market\/queue\/\$\{encodeURIComponent\(job\.id\)\}`, \{ method: 'DELETE' \}\)/);
  assert.match(queue, /if \(job\.after\) return "Waiting, after \{job\.after\.name\}"/);
  // Not waiting: nothing, unless a Cancel came too late (its answer stays while the job runs).
  assert.match(queue, /if \(job\.state !== 'waiting'\) return problem \? <p className=\{`text-xs text-destructive \$\{className\}`\} role="status">\{problem\}<\/p> : null;/);
  assert.match(queue, /job\.cancellable && \(/);
  // The route behind Cancel is for administrators with the CSRF token.
  assert.match(queueRoute, /requireAdmin/);
  assert.match(queueRoute, /verifyCSRFToken/);

  // The app page: a waiting install shows its place and Cancel in place of the progress bar; one cancelled while it
  // waited leaves the page back at Install; an update (or an install asked elsewhere) shows the same note.
  assert.match(detail, /<QueuedNote job=\{waitingInstall \?\? \(queueJob && queueJob\.kind !== 'update' \? queueJob : null\)\} className="mt-2\.5" \/>\n\s+\{!waitingInstall && \(/);
  assert.match(detail, /setInstallPlace\(placeOf\(data\)\)/);
  assert.match(detail, /if \(data\.cancelled\) \{/);
  assert.match(detail, /<QueuedNote job=\{appUpdate \?\? otherInstall\} \/>/);
  assert.match(detail, /<RunningJobNote job=\{appUpdate \?\? otherInstall\} \/>/);
  // The cards: Waiting (the place for a pointer and a screen reader), with Cancel.
  assert.match(rows, /const job = useAppJob\(app\.id\);/);
  assert.match(rows, /if \(job\?\.state === 'waiting'\) \{/);
  assert.match(rows, /title=\{place\}/);
  // A Cancel that did not go says why on the card.
  assert.match(rows, /const text = await cancel\(job\);\n\s+setCancelling\(false\);\n\s+if \(text\) setCancelProblem\(\{ jobId: job\.id, text \}\);/);
});

test('a running update says its stage in the screen\'s language, by the stage\'s name, never the provider\'s words', () => {
  const queue = read('src/components/market/app-queue-status.tsx');
  const settings = read('src/components/settings-shell/apps-client.tsx');
  const embed = read('src/app/embed/apps/client.tsx');
  const catalogues = ['en', 'ru', 'es', 'de', 'fr'].map((lang) => JSON.parse(read(`messages/${lang}.json`)).appQueue);
  const keys = ['stageDownload', 'stageStopping', 'stageRestorePoint', 'stageNewImage', 'stageStarting', 'stageHealthCheck', 'stageDone', 'stageAnswering', 'stillStarting', 'dataKept'];
  for (const catalogue of catalogues) for (const key of keys) assert.ok(catalogue[key], `appQueue.${key} in every language`);
  assert.match(queue, /download: 'stageDownload', stopping: 'stageStopping', 'restore-point': 'stageRestorePoint', 'new-image': 'stageNewImage',\n\s+starting: 'stageStarting', 'health-check': 'stageHealthCheck', done: 'stageDone',\n\s+answering: 'stageAnswering',/);
  assert.match(queue, /const key = progress\.shown \? undefined : STAGE_KEYS\[progress\.updateStage as keyof typeof STAGE_KEYS\];/);
  // Settings: the stream it started and an update it only sees in the queue; the dashboard's card; the Market's note.
  assert.match(settings, /message: event\.stage === "rebuilding" \? stageText\(event, event\.message\)\s*: event\.code === "folders-refused" && Array\.isArray\(event\.householdRefusals\)\s*\? folderRefusals\(event\.householdRefusals as FolderProblem\[\]\)\s*: event\.stage === "completed" && \(event\.finished \?\? event\.message\) === UPDATE_COMPLETE_TEXT \? [^\n]*data was kept[^\n]*\s*: event\.finished \?\? event\.message,/);
  // An app still starting is said on a line of its own, whole, beside what the update did.
  assert.match(settings, /\.\.\.\(event\.stillStarting \? \{ stillStarting: [^\n]*still starting/);
  assert.match(settings, /\{status\.stillStarting && <p className="[^"]*overflow-wrap:anywhere[^"]*">\{status\.stillStarting\}<\/p>\}/);
  for (const catalogue of catalogues) assert.match(catalogue.stillStarting, /\{app\}/);
  assert.match(settings, /message: stageText\(queueJob\.progress\)/);
  assert.match(embed, /\{stageText\(job\.progress, /);
  // Said in words ("Updating Immich: Stopping the app"), in every language.
  assert.match(queue, /\{stage \? "Updating \{job\.name\}: \{stage\}"/);
  for (const catalogue of catalogues) assert.match(catalogue.runningUpdateStage, /\{app\}.*\{stage\}/);
});
