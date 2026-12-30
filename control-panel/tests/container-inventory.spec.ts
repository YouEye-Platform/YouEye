/** One list of every container (docs/control-panel.md "Usage"): whose each is, and what is wrong with it now. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInventory, type IncusInstance, type InventoryInput } from '../src/lib/containers/inventory';
import type { HealthIssue } from '../src/lib/health/issues';
import type { InstallMetadata } from '../src/lib/market/types';

const running = (name: string, config: Record<string, string> = {}, project = 'default'): IncusInstance => ({
  name, project, status: 'Running', last_used_at: '2027-01-30T08:00:00Z', config });
const stopped = (name: string, config: Record<string, string> = {}, project = 'default'): IncusInstance => ({ ...running(name, config, project), status: 'Stopped' });
const app = (appId: string, containers: InstallMetadata['containers'], more: Partial<InstallMetadata> = {}) => ({
  appId, containers, lifecycleState: 'active', ...more }) as unknown as InstallMetadata;
const issue = (id: string, more: Partial<HealthIssue> = {}): HealthIssue => ({
  id, severity: 'error', source: 'test', title: id, body: '', firstSeen: '2027-01-30T08:41:00.000Z', lastSeen: '2027-01-30T09:00:00.000Z',
  count: 1, fixable: false, state: 'open', ...more });
const notes = app('notes', [{ name: 'main', containerName: 'app-notes', type: 'oci', primary: true }]);
const photos = app('photos', [
  { name: 'server', containerName: 'app-photos-server', type: 'oci', primary: true },
  { name: 'machine-learning', containerName: 'app-photos-machine-learning', type: 'oci', role: 'worker' },
  { name: 'db', containerName: 'app-photos-db', type: 'oci', role: 'database' }]);
const photosUp = photos.containers.map((container) => running(container.containerName));

function inventory(input: Partial<InventoryInput>) {
  return buildInventory({ instances: [], apps: [], damaged: [], retained: [], issues: [], held: () => false, names: new Map(), ...input });
}
const only = (input: Partial<InventoryInput>, name: string, project = 'default') => {
  const found = inventory(input).containers.filter((container) => container.name === name && container.project === project);
  assert.equal(found.length, 1, `${project}/${name} once`);
  return found[0];
};

test('YouEye\'s own parts, one after the other, with who restarts each', () => {
  const names = ['youeye-ui', 'youeye-control', 'youeye-id', 'youeye-drive', 'youeye-pointer', 'youeye-api', 'youeye-postgres', 'youeye-caddy', 'youeye-pihole'];
  const { containers } = inventory({ instances: names.map((name) => running(name)) });
  assert.equal(containers.length, names.length);
  assert.ok(containers.every((container) => container.kind === 'youeye' && !container.trouble && container.since === '2027-01-30T08:00:00.000Z'));
  assert.deepEqual(containers.filter((container) => container.restart === 'self').map((container) => container.name), ['youeye-api', 'youeye-drive']);
  assert.equal(only({ instances: [running('youeye-ui')] }, 'youeye-ui').youeye, 'dashboard');
});

test('an app of one container and an app of three, each container with its part in it', () => {
  const { containers, apps } = inventory({ instances: [running('app-notes'), ...photosUp], apps: [notes, photos],
    names: new Map([['photos', { name: 'Photos of home', icon: 'https://market.example/p.svg', category: 'media' }]]) });
  assert.deepEqual(containers.map((container) => [container.name, container.kind, container.appId, container.role, container.part, container.restart]), [
    ['app-notes', 'app', 'notes', 'main', 'main', 'yes'],
    ['app-photos-db', 'app', 'photos', 'database', 'db', 'yes'],
    ['app-photos-machine-learning', 'app', 'photos', 'other', 'machine-learning', 'yes'],
    ['app-photos-server', 'app', 'photos', 'main', 'server', 'yes']]);
  assert.deepEqual(apps.map((entry) => [entry.id, entry.name, entry.enabled]), [['notes', 'notes', true], ['photos', 'Photos of home', true]]);
});

test('an app that is turned off has nothing wrong, and says since when', () => {
  const off = { ...notes, enabled: false, desiredState: 'stopped', disabledAt: '2027-01-29T21:30:00.000Z' } as InstallMetadata;
  const input = { instances: [stopped('app-notes')], apps: [off], issues: [issue('app.notes.health')] };
  const container = only(input, 'app-notes');
  assert.equal(container.trouble, null);
  assert.equal(container.restart, 'off');
  assert.equal(container.since, '2027-01-29T21:30:00.000Z');
  assert.deepEqual(inventory(input).apps[0], { id: 'notes', name: 'notes', icon: null, enabled: false, offSince: '2027-01-29T21:30:00.000Z' });
});

test('each kind of trouble, and its end', () => {
  const base = { instances: [stopped('app-photos-machine-learning'), running('app-photos-server'), running('app-photos-db'), running('youeye-pihole')], apps: [photos] };
  assert.deepEqual(only(base, 'app-photos-machine-learning').trouble, { code: 'stopped', since: null });
  assert.equal(only(base, 'app-photos-machine-learning').restart, 'not-running');
  const loop = issue('container.app-photos-machine-learning.crash-loop');
  assert.deepEqual(only({ ...base, issues: [loop] }, 'app-photos-machine-learning').trouble, { code: 'keeps-stopping', since: loop.firstSeen });
  // Between two tries it runs for a moment: it still keeps stopping.
  assert.equal(only({ ...base, instances: photosUp, issues: [loop] }, 'app-photos-machine-learning').trouble?.code, 'keeps-stopping');
  // The app's own health check is about the container people open.
  const sick = issue('app.photos.health', { severity: 'warning' });
  assert.deepEqual(only({ ...base, issues: [sick] }, 'app-photos-server').trouble, { code: 'not-answering', since: sick.firstSeen });
  assert.equal(only({ ...base, issues: [sick] }, 'app-photos-db').trouble, null);
  const down = issue('service.pihole.down');
  assert.deepEqual(only({ ...base, issues: [down] }, 'youeye-pihole').trouble, { code: 'not-answering', since: down.firstSeen });
  assert.equal(only({ ...base, instances: [stopped('youeye-pihole')], issues: [down] }, 'youeye-pihole').trouble?.code, 'stopped');
  // Over: Health resolved it, the containers run.
  const over = [loop, sick, down].map((entry) => ({ ...entry, state: 'resolved' as const }));
  assert.ok(inventory({ instances: [...photosUp, running('youeye-pihole')], apps: [photos], issues: over }).containers.every((container) => !container.trouble));
});

test('a container an update or a backup holds is stopped on purpose; one of an app being installed too', () => {
  const instances = [stopped('app-notes'), stopped('youeye-postgres')];
  assert.ok(inventory({ instances, apps: [notes], held: () => true }).containers.every((container) => !container.trouble));
  assert.equal(only({ instances, apps: [{ ...notes, lifecycleState: 'installing' } as InstallMetadata] }, 'app-notes').trouble, null);
});

test('a container the record names and Incus does not have is said', () => {
  const input = { instances: photosUp.slice(0, 2), apps: [photos] };
  assert.deepEqual(only(input, 'app-photos-db').trouble, { code: 'missing', since: null });
  assert.equal(only(input, 'app-photos-db').restart, 'none');
  assert.equal(only({ ...input, held: (name) => name === 'app-photos-db' }, 'app-photos-db').trouble, null);
});

test('copies kept from an update, of an app and of YouEye\'s parts', () => {
  const labels = { 'user.youeye.app_id': 'notes', 'user.youeye.update_operation': 'op-1', 'user.youeye.update_source': 'app-notes' };
  const input = { apps: [notes], instances: [running('app-notes', labels), stopped('ye-rollback-0123-0', labels), stopped('youeye-api-previous'), stopped('youeye-pointer-previous')] };
  // The app's own container keeps the labels until the update is cleaned up: it is the app's.
  assert.equal(only(input, 'app-notes').kind, 'app');
  const copy = only(input, 'ye-rollback-0123-0');
  assert.deepEqual([copy.kind, copy.kept, copy.appId, copy.restart, copy.trouble], ['kept', 'app-update', 'notes', 'none', null]);
  assert.deepEqual([only(input, 'youeye-api-previous').kept, only(input, 'youeye-api-previous').youeye], ['part-update', 'agents']);
  assert.equal(only(input, 'youeye-pointer-previous').kept, 'ai-update');
  // Running, it is not what an update keeps.
  assert.equal(only({ instances: [running('youeye-api-previous')] }, 'youeye-api-previous').kind, 'unknown');
});

test('what a removed app left is kept, and its app is named', () => {
  const plex = app('plex', [], { retainedRoots: { schemaVersion: 1, state: 'ready', roots: [{ sourceName: 'app-plex', retainedName: 'ye-retained-1-0', ownerId: 'o', pool: 'default' }] } });
  const input = { instances: [stopped('ye-retained-1-0')], retained: [plex] };
  assert.deepEqual([only(input, 'ye-retained-1-0').kind, only(input, 'ye-retained-1-0').kept, only(input, 'ye-retained-1-0').appId], ['kept', 'removed-app', 'plex']);
  assert.deepEqual(inventory(input).apps.map((entry) => entry.id), ['plex']);
});

test('an unknown container: in the default project System updates wait for it, elsewhere they do not', () => {
  const instances = [running('test-debian'), running('test-debian', {}, 'lab'), running('app-notes', {}, 'lab')];
  assert.deepEqual([only({ instances }, 'test-debian').kind, only({ instances }, 'test-debian').holdsUpdates], ['unknown', true]);
  assert.deepEqual([only({ instances }, 'test-debian', 'lab').kind, only({ instances }, 'test-debian', 'lab').holdsUpdates], ['unknown', undefined]);
  // A name like an app's is no proof.
  assert.equal(only({ instances, apps: [notes] }, 'app-notes', 'lab').kind, 'unknown');
  assert.equal(only({ instances: [running('app-other')], apps: [notes] }, 'app-other').kind, 'unknown');
  assert.equal(only({ instances: [running('app-other', { 'user.youeye.app_id': 'gone' })], apps: [notes] }, 'app-other').kind, 'unknown');
});

test('a damaged install record is said, and its containers are not called unknown', () => {
  const input = { instances: [running('app-notes', { 'user.youeye.app_id': 'notes' })], damaged: ['notes'] };
  assert.deepEqual([only(input, 'app-notes').kind, only(input, 'app-notes').appId, only(input, 'app-notes').restart], ['app', 'notes', 'none']);
  assert.deepEqual(inventory(input).damaged, ['notes']);
  assert.equal(inventory(input).apps[0].damaged, true);
});

test('the image is named as people know it, and nothing else of the config is taken', () => {
  const config = { 'image.description': 'docker.io/valkey/valkey (OCI)', 'image.oci.version': '8.1', 'environment.PASSWORD': 'marker', 'user.secret': 'marker' };
  const input = { instances: [running('one', config), running('youeye-ui', { 'image.description': 'OCI image (OCI, sha256:6de2)', 'image.oci.version': '0.13.0' })] };
  assert.deepEqual(only(input, 'one').image, { name: 'docker.io/valkey/valkey', version: '8.1' });
  assert.deepEqual(only(input, 'youeye-ui').image, { name: 'YouEye', version: '0.13.0' });
  assert.doesNotMatch(JSON.stringify(inventory(input)), /marker/);
});
