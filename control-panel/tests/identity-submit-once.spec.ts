import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { submitOnceScript } from '../src/lib/identity/submit-once';

// YouEye ID's consent page stays on screen after Continue until the app's sign-in callback answers (an app's
// first sign-in can take a while). A second press must send nothing. The script runs here against a small stand-in
// for the page's form: the browser's own behaviour that matters is that a disabled button is not in the form data.
const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

type Listener = (event: any) => void;
function page(withStatus = true) {
  const listeners: Record<string, Listener[]> = {};
  const windowListeners: Record<string, Listener[]> = {};
  const button = (name: string, value: string, text: string, pendingText?: string) => {
    const clicks: Listener[] = [];
    return {
      name, value, textContent: text, disabled: false,
      dataset: { ...(pendingText ? { pendingText } : {}) } as Record<string, string>,
      addEventListener: (type: string, listener: Listener) => { if (type === 'click') clicks.push(listener); },
      click: () => { for (const listener of clicks) listener({}); },
    };
  };
  const deny = button('decision', 'deny', 'Cancel');
  const approve = button('decision', 'approve', 'Continue', 'Opening Nextcloud…');
  const status = { hidden: true };
  const hidden: any[] = [];
  const form = {
    addEventListener: (type: string, listener: Listener) => { (listeners[type] ??= []).push(listener); },
    querySelectorAll: (selector: string) => selector === 'button[type=submit]' ? [deny, approve]
      : selector === 'input[data-choice]' ? hidden.filter((input) => 'choice' in input.dataset) : [],
    querySelector: (selector: string) => selector === '.pending' && withStatus ? status : null,
    appendChild: (input: any) => { input.remove = () => hidden.splice(hidden.indexOf(input), 1); hidden.push(input); },
  };
  const document = {
    getElementById: (id: string) => id === 'consent-form' ? form : null,
    createElement: () => ({ dataset: {} as Record<string, string> }),
  };
  const window = { addEventListener: (type: string, listener: Listener) => { (windowListeners[type] ??= []).push(listener); } };
  new Function('document', 'window', submitOnceScript('consent-form'))(document, window);
  // What the browser would send for a submit by `submitter`: the form's enabled named buttons are left out except
  // the submitter (when enabled), plus the hidden fields. A press clicks the button first; `legacy` is a browser
  // without `SubmitEvent.submitter` (old Safari/iOS), whose submit event names no button.
  const submit = (submitter: typeof approve | null, { legacy = false } = {}) => {
    let cancelled = false;
    submitter?.click();
    const event = { submitter: legacy ? undefined : submitter, preventDefault: () => { cancelled = true; } };
    for (const listener of listeners.submit ?? []) listener(event);
    if (cancelled) return null;
    const data: [string, string][] = hidden.map((input) => [input.name, input.value]);
    if (submitter && !submitter.disabled) data.unshift([submitter.name, submitter.value]);
    return data;
  };
  const pageshow = (persisted: boolean) => { for (const listener of windowListeners.pageshow ?? []) listener({ persisted }); };
  return { deny, approve, status, hidden, submit, pageshow };
}

test('the first Continue is sent with its choice; a second press sends nothing', () => {
  const p = page();
  assert.deepEqual(p.submit(p.approve), [['decision', 'approve']]);
  assert.equal(p.approve.disabled, true);
  assert.equal(p.deny.disabled, true);
  assert.equal(p.approve.textContent, 'Opening Nextcloud…');
  assert.equal(p.status.hidden, false);
  assert.equal(p.submit(p.approve), null);
  assert.equal(p.submit(p.deny), null);
  assert.equal(p.hidden.length, 1);
});

test('Cancel is sent as deny and shows no pending text', () => {
  const p = page();
  assert.deepEqual(p.submit(p.deny), [['decision', 'deny']]);
  assert.equal(p.deny.textContent, 'Cancel');
  assert.equal(p.status.hidden, true);
  assert.equal(p.submit(p.approve), null);
});

test('back on the page from the back/forward cache, the form works again', () => {
  const p = page();
  p.submit(p.approve);
  p.pageshow(false);
  assert.equal(p.approve.disabled, true, 'a normal load is not a restore');
  p.pageshow(true);
  assert.equal(p.approve.disabled, false);
  assert.equal(p.deny.disabled, false);
  assert.equal(p.approve.textContent, 'Continue');
  assert.equal(p.status.hidden, true);
  assert.equal(p.hidden.length, 0);
  assert.deepEqual(p.submit(p.deny), [['decision', 'deny']]);
});

test('a form without a status line still submits once', () => {
  const p = page(false);
  assert.deepEqual(p.submit(p.approve), [['decision', 'approve']]);
  assert.equal(p.approve.disabled, true);
  assert.equal(p.submit(p.approve), null);
});

test('without SubmitEvent.submitter (old Safari/iOS) the clicked Continue is still sent as approve', () => {
  const p = page();
  assert.deepEqual(p.submit(p.approve, { legacy: true }), [['decision', 'approve']]);
  assert.equal(p.approve.disabled, true);
  assert.equal(p.approve.textContent, 'Opening Nextcloud…');
  assert.equal(p.submit(p.approve, { legacy: true }), null);
  const cancel = page();
  assert.deepEqual(cancel.submit(cancel.deny, { legacy: true }), [['decision', 'deny']]);
  // After a back/forward restore the earlier click does not count: the next press names itself.
  p.pageshow(true);
  assert.deepEqual(p.submit(p.deny, { legacy: true }), [['decision', 'deny']]);
});

test('a submit that names no button leaves the buttons enabled, so the browser sends the pressed one', () => {
  const p = page();
  assert.deepEqual(p.submit(null, { legacy: true }), []);
  assert.equal(p.approve.disabled, false);
  assert.equal(p.deny.disabled, false);
  assert.equal(p.hidden.length, 0);
  assert.equal(p.submit(p.approve), null, 'still once');
});

test('the consent and sign-in pages run the script on their forms', () => {
  const consent = readFileSync(join(root, 'src/app/application/o/authorize/route.ts'), 'utf8');
  assert.match(consent, /<form method="post" id="consent-form" action=/);
  assert.match(consent, /<script>\$\{submitOnceScript\('consent-form'\)\}<\/script>/);
  assert.match(consent, /<p class="pending" role="status" hidden>/);
  assert.match(consent, /value="approve" data-pending-text=/);
  const login = readFileSync(join(root, 'src/app/identity/login/route.ts'), 'utf8');
  assert.match(login, /<script>\$\{submitOnceScript\('login-form'\)\}<\/script>/);
});
