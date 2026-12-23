import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return path.endsWith(".tsx") ? englishInterfaceSource(readFileSync(join(root, path), "utf8")) : readFileSync(join(root, path), "utf8");
}

test('Settings apps list exposes a real update action for pending app updates', () => {
  const client = read('src/components/settings-shell/apps-client.tsx');
  const statusRoute = read('src/app/settings/api/updates/status/route.ts');

  assert.match(client, /function updateApp\(\s*appId: string,/);
  assert.match(client, /\/settings\/api\/auth\/csrf/);
  assert.match(client, /\/settings\/api\/updates\/status/);
  assert.doesNotMatch(client, /fetch\("\/api\/updates\/status"\)/);
  assert.match(client, /\/settings\/api\/apps\/\$\{encodeURIComponent\(appId\)\}\/update/);
  assert.match(client, /"X-CSRF-Token": csrfToken/);
  assert.match(client, /onClick=\{\(\) => \(app\.systemManaged \? openConfirm\(app\) : updateApp\(app\.id\)\)\}/);
  assert.match(client, /isUpdating \? "Updating" : "Update"/);
  assert.doesNotMatch(client, /<Badge variant="secondary">Update<\/Badge>/);
  assert.match(statusRoute, /export \{ GET \} from ['"]@\/app\/api\/updates\/status\/route['"]/);
});

test('Settings app update route is admin-scoped and reuses existing update engines', () => {
  const route = read('src/app/settings/api/apps/[appId]/update/route.ts');

  assert.match(route, /getSession/);
  assert.match(route, /verifyCSRFToken/);
  assert.match(route, /session\?\.isAdmin/);
  assert.match(route, /updateLXDApp/);
  assert.match(route, /handleMarketUpdate\(request, appId, 'json'\)/);
  assert.match(read('src/lib/market/update-http.ts'), /updateMarketApp/);
  assert.match(route, /updateSystemContainerApp/);
  assert.doesNotMatch(route, /updateOCIApp/);
  assert.doesNotMatch(route, /spineClient\.update(Control|Self)/);
  // Incus and the host packages update with the System release: no apt route through Spine.
  assert.doesNotMatch(route, /spineClient|host-system|incus/);
});

test('an update that waits its turn shows after which app, with Cancel, in Settings and the dashboard', () => {
  const client = read('src/components/settings-shell/apps-client.tsx');
  const embed = read('src/app/embed/apps/client.tsx');

  // The stream's queued frame is the update's place; the shared queue also shows one the night or another page asked
  // for, and a running one this page did not start (opened later).
  assert.match(client, /event\.stage === "queued" \? \{/);
  assert.match(client, /const queueJob = app\.category === "user" \? activeJobOf\(queue\.jobs, app\.id, \["update"\]\) : null;/);
  // The app's job as it is (it shows only while waiting, or a too-late Cancel's answer while it runs).
  assert.match(client, /<QueuedNote job=\{queueJob\} className="mt-2" \/>/);
  assert.match(client, /status\.status !== "idle" && status\.status !== "queued"/);
  assert.match(client, /queueJob\?\.state === "running" && !activeRequests\.current\.has\(app\.id\)/);
  // A cancelled update is not a failure.
  assert.match(client, /event\.code === "cancelled" \? \{/);

  // The dashboard embed gets the job (202) and follows it in the queue: waiting with Cancel, then progress, then what
  // the end asks for (setup files, values) or why it failed.
  assert.match(embed, /if \(res\.status === 202\) \{/);
  assert.match(embed, /ownJobs\.current\.set\(body\.job\.id, appId\)/);
  assert.match(embed, /if \(code === "setup-changed"\) setSetupChangedId\(appId\);/);
  assert.match(embed, /else if \(code === "input-required"\) setInputsNeeded\(\{ appId, kind: "inputs" \}\);/);
  assert.match(embed, /else if \(code === "folders-widened"\) setInputsNeeded\(\{ appId, kind: "folders" \}\);/);
  assert.match(embed, /const job = useAppJob\(isUserApp \? app\.id : null, \["update"\]\);/);
  assert.match(embed, /\{job\?\.state === "waiting" && \(/);
  assert.match(embed, /cancelJob\(job\)/);
  assert.match(embed, /\{job\?\.state === "running" && \(/);
});
