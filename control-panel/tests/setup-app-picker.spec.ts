// Run: node --import tsx --test tests/setup-app-picker.spec.ts
// "Setting up your home" with the app picker (src/components/setup/SetupProvisioning.tsx, SetupAppPicker.tsx and
// app/setup/page.tsx): the picker stays when setup ends, the status says the server is ready, Continue moves on (no
// jump), a reload with picks not yet passed on reopens the ready screen, and the upload choice goes to its step.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as nextIntl from 'next-intl';
import SetupProvisioning from '../src/components/setup/SetupProvisioning';
import { windowFits } from '../src/components/setup/use-window-fit';
import SetupAppPicker from '../src/components/setup/SetupAppPicker';
import {
  afterSetupCompletes, continueTarget, listOf, needsConfirm, orderedPicks, pickedApps, provisioningActions, reloadAfterSetup,
  starterAppMessageKey, type PickerList,
} from '../src/lib/setup/app-picks-view';
import { STARTER_GROUPS } from '../src/lib/setup/starter-apps';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const LANGUAGES = ['en', 'ru', 'es', 'de', 'fr'];
const messages = (locale: string) => JSON.parse(readFileSync(path.join(root, 'messages', `${locale}.json`), 'utf8'));
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

const { NextIntlClientProvider } = nextIntl;

function html(element: ReturnType<typeof createElement>, locale = 'en'): string {
  return renderToStaticMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' }, element))
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

const LIST: PickerList = {
  state: 'ready',
  groups: STARTER_GROUPS.map((group) => ({ id: group.id, apps: group.apps.map((id) => ({ id, name: id === 'immich' ? 'Immich' : id === 'vaultwarden' ? 'Vaultwarden' : id, icon: `/api/setup/app-picks/icon/${id}` })) })),
};
const STEPS = ['config', 'caddy', 'dns', 'ai', 'sso_control', 'sso_ui', 'finalize'].map((id) => ({ id, label: id, status: 'done' as const }));

function provisioning(props: Partial<Parameters<typeof SetupProvisioning>[0]>, locale = 'en') {
  return html(createElement(SetupProvisioning, {
    steps: STEPS, isComplete: true, error: '', onRetry: () => {}, onComplete: () => {},
    picker: createElement(SetupAppPicker, { list: LIST, picks: ['immich', 'vaultwarden'], onToggle: () => {} }),
    picked: pickedApps(LIST, ['immich', 'vaultwarden']), onContinue: () => {}, ...props,
  }), locale);
}

// ─── The page's states ──────────────────────────────────────

test('setup complete and the server answering: Continue, and no jump to the next screen', () => {
  assert.equal(provisioningActions({ error: false, isComplete: true, serverReady: true }), 'continue');
  assert.equal(afterSetupCompletes('youeye-names'), 'wait-for-control-panel');
  assert.equal(afterSetupCompletes('selfsigned'), 'wait-for-control-panel');
  // handleProvisioningComplete waits for the Control Panel, then shows Continue: it never navigates itself.
  const page = source('src/app/setup/page.tsx');
  const complete = page.slice(page.indexOf('const handleProvisioningComplete'), page.indexOf('const handleContinue'));
  assert.match(complete, /waitForControlPanelReady\(\)\.then\(\(\) => \{\s*setSetupRestarting\(false\);\s*setServerReady\(true\);/);
  assert.doesNotMatch(complete, /router\.|goToStep\(/);
  const continued = page.slice(page.indexOf('const handleContinue'));
  assert.match(continued.slice(0, 900), /await confirmPicks\(\);[\s\S]*continueTarget\(tlsChoice\) === 'upload-step'[\s\S]*goToStep\(5\)[\s\S]*router\.replace\(SETUP_COMPLETE_PATH\)/);
});

test('while setup runs or the Control Panel restarts: Continue is there, off; after a failed step: Try again', () => {
  assert.equal(provisioningActions({ error: false, isComplete: false, serverReady: false }), 'waiting');
  assert.equal(provisioningActions({ error: false, isComplete: true, serverReady: false }), 'waiting');
  assert.equal(provisioningActions({ error: true, isComplete: false, serverReady: false }), 'retry');
  assert.equal(provisioningActions({ error: true, isComplete: true, serverReady: true }), 'retry');
});

test('the upload choice shows Continue at once and goes on to the certificate step; the others to the ready page', () => {
  assert.equal(afterSetupCompletes('upload'), 'show-continue');
  assert.equal(continueTarget('upload'), 'upload-step');
  assert.equal(continueTarget('youeye-names'), 'setup-complete');
  assert.equal(continueTarget('byo-provider'), 'setup-complete');
});

test('a reload after setup: picks not passed on reopen the ready screen; confirmed, none or no answer go on as before', () => {
  assert.equal(reloadAfterSetup({ exists: true, confirmed: false }), 'ready-picker');
  assert.equal(reloadAfterSetup({ exists: true, confirmed: true }), 'setup-complete');
  assert.equal(reloadAfterSetup({ exists: false, confirmed: false }), 'setup-complete');
  assert.equal(reloadAfterSetup(null), 'setup-complete');
  // The page asks before it leaves for /setup-complete, and reopens step 4 complete with no setup run.
  const page = source('src/app/setup/page.tsx');
  const done = page.slice(page.indexOf('if (config.setup_completed) {'), page.indexOf('// A saved design or name'));
  assert.match(done, /askBox\('\/api\/setup\/app-picks\?list=0'/);
  assert.match(done, /reloadAfterSetup\(kept\) === 'setup-complete'\) \{\s*router\.replace\(SETUP_COMPLETE_PATH\);/);
  assert.match(done, /provisioningStarted\.current = true;[\s\S]*setSetupComplete\(true\);\s*setServerReady\(true\);\s*setStep\(4\);/);
});

test('Continue passes on a kept file (even an emptied one) or unsaved picks; nothing picked and nothing kept skips it', () => {
  assert.equal(needsConfirm({ stored: false, picks: [] }), false);
  assert.equal(needsConfirm({ stored: true, picks: [] }), true);
  assert.equal(needsConfirm({ stored: false, picks: ['immich'] }), true);
});

test('picks keep the list\'s order, and their names come from the list', () => {
  assert.deepEqual(orderedPicks(LIST, ['wallabag', 'immich', 'vaultwarden', 'immich']), ['immich', 'vaultwarden', 'wallabag']);
  assert.deepEqual(orderedPicks({ state: 'unavailable' }, ['wallabag', 'immich']), ['wallabag', 'immich']);
  assert.deepEqual(pickedApps(LIST, ['vaultwarden', 'immich']).map((app) => app.name), ['Immich', 'Vaultwarden']);
  assert.deepEqual(pickedApps({ state: 'unavailable' }, ['immich']), [{ id: 'immich', name: 'immich', icon: null }]);
});

test('no Market list, or an empty one, is the "can\'t be loaded" line', () => {
  assert.deepEqual(listOf({ groups: [], reason: 'not read', exists: false, apps: [], confirmed: false }), { state: 'unavailable' });
  assert.deepEqual(listOf({ groups: [{ id: 'photos', apps: [] }], exists: false, apps: [], confirmed: false }), { state: 'unavailable' });
  assert.equal(listOf({ groups: LIST.state === 'ready' ? LIST.groups : [], exists: false, apps: [], confirmed: false }).state, 'ready');
});

test('the page is as high as the window only where the bars leave the list room', () => {
  assert.equal(windowFits(640, 300), true);
  assert.equal(windowFits(479, 100), false); // a phone on its side
  assert.equal(windowFits(844, 660), false); // large text
});

// ─── What the screen shows ──────────────────────────────────

test('ready: "Your server is ready." with the bar full, the picker still there, the picks and Continue', () => {
  const page = provisioning({ serverReady: true });
  assert.match(page, /role="status"[^>]*>.*Your server is ready\./s);
  assert.match(page, /style="width:100%"/);
  assert.match(page, /7 \/ 7<span class="sr-only"> steps complete/);
  assert.match(page, /What would you like your server to do\?/);
  assert.match(page, /<span aria-hidden="true">2 apps picked\.<\/span><span class="sr-only">2 picked: Immich and Vaultwarden<\/span>/);
  assert.match(page, /<span class="setup-picked-icons" aria-hidden="true">.*icon\/immich.*icon\/vaultwarden/s);
  assert.match(page, /<button(?![^>]*(?:disabled=""|aria-describedby))[^>]*>Continue<\/button>/);
  assert.doesNotMatch(page, /You can continue when your server is ready/);
  assert.doesNotMatch(page, /Try Again/);
});

test('still setting up: the picker, the picks, and Continue off with its reason', () => {
  const running = provisioning({ isComplete: false, steps: STEPS.map((step, i) => ({ ...step, status: i < 2 ? 'done' : i === 2 ? 'running' : 'pending' })), serverReady: false });
  assert.match(running, /role="status"[^>]*>.*>dns</s);
  assert.match(running, /2 \/ 7/);
  assert.match(running, /2 picked: Immich and Vaultwarden/);
  const off = (page: string) => {
    assert.match(page, /<p id="setup-continue-when">You can continue when your server is ready\.<\/p>/);
    assert.match(page, /<button[^>]*disabled=""[^>]*aria-describedby="setup-continue-when"[^>]*>Continue<\/button>/);
  };
  off(running);
  // From the first moment, before the server named a step; and nothing picked says so beside the reason.
  off(provisioning({ isComplete: false, steps: [], serverReady: false, picked: undefined }));
  assert.match(provisioning({ isComplete: false, serverReady: false, picked: [] }), /<p>No apps picked\. You can add them later\.<\/p>/);
  // Complete, the Control Panel restarting: still off.
  off(provisioning({ isRestarting: true, serverReady: false }));
});

test('a failed step keeps the picker and the picks, with Try again', () => {
  const failed = provisioning({ isComplete: false, error: 'The address could not be checked', serverReady: false });
  assert.match(failed, /role="alert"[^>]*>.*The address could not be checked/s);
  // The step that failed is named with the error, and its place in the list is open above the apps.
  const named = provisioning({ isComplete: false, error: 'No answer', serverReady: false, steps: [{ id: 'dns', label: 'Web address', status: 'error', message: 'timeout' }] });
  assert.match(named, /role="alert"[^>]*>.*Web address<\/p><p>No answer/s);
  assert.match(named, /<details[^>]*open="">.*: failed<.*timeout.*What would you like/s);
  assert.match(failed, /What would you like/);
  assert.match(failed, /2 picked/);
  assert.match(failed, />Try Again</);
  assert.doesNotMatch(failed, />Continue<|You can continue when/);
});

test('passing the picks on: Continue waits, and a failure says so and offers Continue again', () => {
  const busy = provisioning({ serverReady: true, continuing: true });
  assert.match(busy, /<button[^>]*disabled=""[^>]*aria-busy="true"[^>]*>.*Passing on your picks…<\/button>/s);
  const failed = provisioning({ serverReady: true, continueError: 'Your picks couldn\'t be passed on to the server: The server didn\'t answer. Press Continue to try again.' });
  assert.match(failed, /role="alert"[^>]*data-tone="danger"[^>]*>Your picks couldn't be passed on/);
  assert.match(failed, /<button(?![^>]*disabled="")[^>]*>Continue<\/button>/);
});

test('each app is a labelled checkbox with its icon, its line and its name, by group', () => {
  const picker = html(createElement(SetupAppPicker, { list: LIST, picks: ['immich'], onToggle: () => {} }));
  assert.match(picker, /<legend class="setup-app-group-title">Photos and memories<\/legend>/);
  assert.match(picker, /<label for="setup-app-immich" class="setup-app-row"><input id="setup-app-immich" type="checkbox" checked=""\/>/);
  assert.match(picker, /<span class="setup-app-tick" aria-hidden="true"><svg/);
  assert.match(picker, /<img[^>]* src="\/api\/setup\/app-picks\/icon\/immich"[^>]* alt=""/);
  assert.match(picker, /<span class="setup-app-does">Back up the photos and videos on your phone<\/span><span class="setup-app-name">Immich<\/span>/);
  assert.match(picker, /<input id="setup-app-jellyfin" type="checkbox"\/>/);
  assert.equal((picker.match(/type="checkbox"/g) ?? []).length, 17);
  // Read-only once passed on.
  assert.equal((html(createElement(SetupAppPicker, { list: LIST, picks: [], readOnly: true, onToggle: () => {} })).match(/<fieldset[^>]*disabled=""/g) ?? []).length, 6);
});

const NAMES = {
  photos: { en: 'Photos', ru: 'Фотографии', es: 'Fotos', de: 'Fotos', fr: 'Photos' },
  media: { en: 'Media', ru: 'Медиатека', es: 'Multimedia', de: 'Medien', fr: 'Médias' },
};
const WITH_FOLDERS: PickerList = {
  state: 'ready',
  groups: [{ id: 'watch', apps: [
    { id: 'immich', name: 'Immich', icon: null, folders: { internet: true, view: { whole: [], folders: [{ kind: 'photos', access: 'read', space: 'personal', names: NAMES.photos, private: true }] } } },
    { id: 'jellyfin', name: 'Jellyfin', icon: null, folders: { internet: false, view: { folders: [], whole: [{ space: 'media', names: NAMES.media }] } } },
    { id: 'kavita', name: 'Kavita', icon: null },
    { id: 'navidrome', name: 'Navidrome', icon: null, folders: { internet: true, view: { folders: [], whole: [] } } },
  ] }],
};

test('a ticked app says which household folders it will see, linked to its checkbox; an unticked one says nothing', () => {
  const picker = (picks: string[], locale = 'en') => html(createElement(SetupAppPicker, { list: WITH_FOLDERS, picks, onToggle: () => {} }), locale);
  const none = picker([]);
  assert.doesNotMatch(none, /setup-app-folders|aria-describedby|will see/);

  const immich = picker(['immich']);
  assert.match(immich, /<input id="setup-app-immich" type="checkbox" aria-describedby="setup-app-immich-folders" checked=""\/>/);
  // After the label, so the checkbox's name stays what it does and the app's name.
  assert.match(immich, /<\/label><div id="setup-app-immich-folders" class="setup-app-folders">/);
  assert.match(immich, /Immich will see Photos \(can't change it\)/);
  assert.match(immich, /Immich can see Photos and can reach the internet/);
  assert.equal((immich.match(/setup-app-folders/g) ?? []).length, 1);

  assert.match(picker(['jellyfin']), /Jellyfin can change everything in Media/);
  // No folders, or a view with none: nothing, and no link to nothing.
  assert.doesNotMatch(picker(['kavita', 'navidrome']), /setup-app-folders|aria-describedby/);

  const russian = picker(['immich', 'jellyfin'], 'ru');
  const { createTranslator } = nextIntl;
  const t = createTranslator({ locale: 'ru', messages: messages('ru'), namespace: 'householdFolders' }) as unknown as (key: string, values: Record<string, unknown>) => string;
  assert.ok(russian.includes(t('installSees', { app: 'Immich', folders: 'Фотографии', count: 1 })));
  assert.ok(russian.includes(t('internet', { app: 'Immich', folders: 'Фотографии' })));
  assert.ok(russian.includes(t('whole', { app: 'Jellyfin', folders: 'Медиатека' })));
  assert.doesNotMatch(russian, /Photos|will see|can change/);
});

test('starting a restore forgets the ticked apps', () => {
  assert.match(source('src/app/setup/page.tsx'), /<SetupRestore\s+onStart=\{appPicks\.forget\}/);
  assert.match(source('src/components/setup/SetupRestore.tsx'), /submitted = true;\s*onStart\(\);\s*const res = await fetch\('\/api\/setup\/restore'/);
});

test('no list: one line, and the screen goes on as usual', () => {
  const picker = html(createElement(SetupAppPicker, { list: { state: 'unavailable' }, picks: [], onToggle: () => {} }));
  assert.match(picker, /The app list can't be loaded now\. You can add apps from the Market later\./);
  assert.doesNotMatch(picker, /type="checkbox"/);
  const page = provisioning({ serverReady: true, picked: undefined, picker: createElement(SetupAppPicker, { list: { state: 'unavailable' }, picks: [], onToggle: () => {} }) });
  assert.match(page, />Continue</);
});

test('every language shows the picker and its actions, and the picked line counts', () => {
  for (const locale of LANGUAGES) {
    const text = messages(locale).starterApps;
    const page = provisioning({ serverReady: true, picked: undefined }, locale);
    assert.ok(page.includes(text.serverReady), `${locale} ready`);
    assert.ok(page.includes(text.pickerTitle), `${locale} title`);
    assert.ok(page.includes(`>${text.continue}<`), `${locale} continue`);
    for (const group of STARTER_GROUPS) {
      assert.ok(page.includes(text.groups[group.id]), `${locale} ${group.id}`);
      for (const id of group.apps) assert.ok(page.includes(text.apps[starterAppMessageKey(id)]), `${locale} ${id}`);
    }
  }
});
