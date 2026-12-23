// Settings → Keys and access → Details (agents-section.tsx): the panel keeps only the person's edits, on top of the
// grant as the page last read it. An edit stays until the grant shows it, and Save sends only what was edited (the
// edited apps as the apps that change, the scopes only when one was edited), so nothing changed elsewhere, away for a
// while, or not yet read again is put back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  agentAppEdits, agentAppsToSend, agentScopeEdits, editedAppGrants, editedScopes, newerGrant, pendingAppEdits, pendingScopeEdits,
  type AgentAppEdits, type AgentAppGrants, type OfferedAgentApp,
} from '../src/components/keys-access/agent-access-shared';

const app = (id: string, change = false): OfferedAgentApp => ({ id, name: id, change });

/** One Details panel's apps the way AgentRow works them. */
function appsPanel() {
  let edits: AgentAppEdits = {};
  return {
    view(apps: OfferedAgentApp[], held: AgentAppGrants) {
      edits = pendingAppEdits(edits, held);
      return { ticks: editedAppGrants(apps, held, edits), sent: agentAppsToSend(edits, apps, held) };
    },
    tick(apps: OfferedAgentApp[], held: AgentAppGrants, next: AgentAppGrants) { edits = agentAppEdits(edits, apps, held, next); },
  };
}

test('an app away when the panel opened keeps its tick, before and after it is back', () => {
  const held = { 'paperless-ngx': 'read' } as const;
  const details = appsPanel();
  details.tick([app('immich')], held, { immich: 'read' });
  assert.deepEqual(details.view([app('immich')], held).sent, { apps: { immich: 'read' }, shownApps: ['immich'] });
  const back = details.view([app('immich'), app('paperless-ngx')], held);
  assert.deepEqual(back.ticks, { immich: 'read', 'paperless-ngx': 'read' });
  assert.deepEqual(back.sent, { apps: { immich: 'read' }, shownApps: ['immich'] });
});

test('only edited apps are sent, so a tick given elsewhere is never put back', () => {
  const apps = [app('immich'), app('notes')];
  const details = appsPanel();
  assert.equal(details.view(apps, { immich: 'read' }).sent, null);
  // The person unticks Immich; meanwhile Notes is ticked on the consent page and the page has not read it again.
  details.tick(apps, { immich: 'read' }, {});
  assert.deepEqual(details.view(apps, { immich: 'read' }).sent, { apps: {}, shownApps: ['immich'] });
  // Read again: Notes shows ticked, and only Immich is still the person's change.
  const after = details.view(apps, { immich: 'read', notes: 'read' });
  assert.deepEqual(after.ticks, { notes: 'read' });
  assert.deepEqual(after.sent, { apps: {}, shownApps: ['immich'] });
});

test('an edit stays until the grant shows it: a failed reload keeps it, a good one ends it', () => {
  const apps = [app('immich')];
  const details = appsPanel();
  details.tick(apps, {}, { immich: 'read' });
  // Saved, but the reload failed: the page still has the old grant, so the tick and Save stay.
  assert.deepEqual(details.view(apps, {}).ticks, { immich: 'read' });
  assert.notEqual(details.view(apps, {}).sent, null);
  // Read again with the saved grant: done, nothing left to send; a later change elsewhere shows as it is.
  assert.equal(details.view(apps, { immich: 'read' }).sent, null);
  assert.deepEqual(details.view(apps, {}).ticks, {});
});

test('"Also make changes" follows the app, and an edit for an app away waits for it', () => {
  const details = appsPanel();
  const held = { notes: 'change' } as const;
  assert.deepEqual(details.view([app('notes')], held), { ticks: { notes: 'read' }, sent: null });
  assert.deepEqual(details.view([app('notes', true)], held), { ticks: { notes: 'change' }, sent: null });
  // Paperless-ngx unticked, then away at a reload while Immich is ticked: its edit waits, and only Immich is sent.
  const grant = { 'paperless-ngx': 'read' } as const;
  details.tick([app('immich'), app('paperless-ngx')], grant, {});
  details.tick([app('immich')], grant, { immich: 'read' });
  assert.deepEqual(details.view([app('immich')], grant).sent, { apps: { immich: 'read' }, shownApps: ['immich'] });
  assert.deepEqual(details.view([app('immich'), app('paperless-ngx')], grant).sent,
    { apps: { immich: 'read' }, shownApps: ['immich', 'paperless-ngx'] });
});

test('scope ticks are the grant\'s own with the person\'s edits on top, until the grant shows them', () => {
  const shown = ['apps:read', 'notifications:read', 'timeline:read'];
  let edits = agentScopeEdits({}, shown, ['apps:read'], ['apps:read', 'timeline:read']);
  assert.deepEqual(edits, { 'timeline:read': true });
  // A reload with notifications:read given elsewhere: it shows, and the person's timeline tick stays.
  assert.deepEqual(editedScopes(shown, ['apps:read', 'notifications:read'], edits), ['apps:read', 'notifications:read', 'timeline:read']);
  // The page has not read the grant again: the edit stays, and another tick adds to it.
  edits = agentScopeEdits(pendingScopeEdits(edits, ['apps:read']), shown, ['apps:read'], ['apps:read', 'timeline:read', 'notifications:read']);
  assert.deepEqual(edits, { 'timeline:read': true, 'notifications:read': true });
  assert.deepEqual(pendingScopeEdits(edits, ['apps:read', 'timeline:read', 'notifications:read']), {});
});

test('a tick that only changed for the app\'s offer is not an edit; one taken back while unsaved waits', () => {
  const details = appsPanel();
  const held = { notes: 'change' } as const;
  // Notes offers changes: the person takes "Also make changes" away; then Notes offers none for a while.
  details.tick([app('notes', true)], held, { notes: 'read' });
  assert.deepEqual(details.view([app('notes')], held), { ticks: { notes: 'read' }, sent: null });
  // Ticking another app there does not make Notes an edit of its own, and the waiting edit is sent once it offers changes.
  details.tick([app('notes'), app('immich')], held, { notes: 'read', immich: 'read' });
  assert.deepEqual(details.view([app('notes'), app('immich')], held).sent, { apps: { immich: 'read' }, shownApps: ['immich'] });
  assert.deepEqual(details.view([app('notes', true), app('immich')], held).sent,
    { apps: { notes: 'read', immich: 'read' }, shownApps: ['notes', 'immich'] });
});

test('ticking another app, or unticking and ticking back, makes no edit for an app that offers no changes now', () => {
  const held = { notes: 'change' } as const;
  const fresh = appsPanel();
  fresh.tick([app('notes'), app('immich')], held, { notes: 'read', immich: 'read' });
  assert.deepEqual(fresh.view([app('notes', true), app('immich')], held).sent, { apps: { immich: 'read' }, shownApps: ['immich'] });
  const back = appsPanel();
  back.tick([app('notes')], held, {});
  back.tick([app('notes')], held, { notes: 'read' });
  assert.deepEqual(back.view([app('notes', true)], held), { ticks: { notes: 'change' }, sent: null });
});

test('the panel works on its own Save\'s answer while the page\'s copy is older', () => {
  const read = { updatedAt: '2026-12-21T10:00:00.000Z', apps: {} };
  const saved = { updatedAt: '2026-12-21T10:00:05.000Z', apps: { immich: 'read' } };
  assert.equal(newerGrant(read, null), read);
  assert.equal(newerGrant(read, saved), saved);
  const later = { updatedAt: '2026-12-21T10:01:00.000Z', apps: {} };
  assert.equal(newerGrant(later, saved), later);
  // Saved Immich, the reload failed: with the saved grant, unticking Immich is an edit again (not "back to the grant").
  const details = appsPanel();
  details.tick([app('immich')], {}, { immich: 'read' });
  assert.equal(details.view([app('immich')], saved.apps).sent, null);
  details.tick([app('immich')], saved.apps, {});
  assert.deepEqual(details.view([app('immich')], saved.apps).sent, { apps: {}, shownApps: ['immich'] });
});

test('the Details panel keeps pending edits, sends only them, and only the newest read is applied', () => {
  const row = readFileSync(new URL('../src/components/keys-access/agents-section.tsx', import.meta.url), 'utf8');
  assert.match(row, /editedAppGrants\(apps, held, appEdits\)/);
  assert.match(row, /pendingAppEdits\(appEdits, held\)/);
  assert.match(row, /newerGrant\(agent, savedGrant\)/);
  assert.match(row, /if \(answer\.grant\) setSavedGrant\(answer\.grant\)/);
  assert.match(row, /editedScopes\(shown, grant\.scopes, scopeEdits\)/);
  assert.match(row, /\.\.\.\(scopesChanged \? \{ scopes: chosen \} : \{\}\), \.\.\.\(appsToSend \?\? \{\}\)/);
  assert.doesNotMatch(row, /useState\(given\)|useState<string\[\]>\(agent\.scopes\)|setAppEdits\(\{\}\)/);
  const shared = readFileSync(new URL('../src/components/keys-access/agent-access-shared.tsx', import.meta.url), 'utf8');
  assert.match(shared, /asked === latest\.current \? answer : undefined/);
});
