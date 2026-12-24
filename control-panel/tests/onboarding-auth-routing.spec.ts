import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import ts from 'typescript';
import {greetingName} from '../src/lib/identity/greeting-name';

const require = createRequire(import.meta.url);
type Person = {first_name?: string | null; name?: string | null} | null;
function page(session: unknown, person: Person | Error = null) {
  const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
  const source = readFileSync(path.join(root, 'src/app/onboarding/page.tsx'), 'utf8');
  const code = ts.transpileModule(source, {compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  }}).outputText;
  const exports: {default?: () => Promise<unknown>} = {};
  runInNewContext(code, {exports, require(id: string) {
    if (id === 'react/jsx-runtime') return require(id);
    if (id === 'next/navigation') return {redirect(url: string) {throw Error('redirect:' + url);}};
    if (id === '@/lib/auth/session') return {async getSession() {return session;}};
    if (id === '@/lib/identity/store') return {async getUserByUsername() {if (person instanceof Error) throw person; return person;}};
    if (id === '@/lib/identity/greeting-name') return {greetingName};
    if (id === '@/lib/page-title') return {async pageTitle(title: string) {return {title};}};
    if (id === '@/components/onboarding/onboarding-client') return {OnboardingClient() {}};
    throw Error('Unexpected onboarding dependency ' + id);
  }});
  return exports.default!;
}

test('onboarding reauthenticates an ended CP session through its routed SSO endpoint', async () => {
  // Middleware may accept an unexpired JWT whose authoritative ID session has
  // ended. Root /login belongs to UI and loops if its newer session is valid.
  await assert.rejects(page(null)(), /^Error: redirect:\/settings\/api\/auth\/sso\?redirect=\/onboarding$/);
});
test('onboarding retains recovery-session exclusion and ordinary-user rendering', async () => {
  for (const authMethod of ['pam', 'cli']) {
    await assert.rejects(page({authMethod})(), /^Error: redirect:\/settings$/);
  }
  const element = await page({authMethod: 'sso', username: 'ordinary'})() as {props: {name: string}};
  assert.equal(element.props.name, 'ordinary');
});
test('onboarding greets the person by their first name, as the dashboard does', async () => {
  const greet = async (person: Person | Error) =>
    ((await page({authMethod: 'sso', username: 'sam'}, person)()) as {props: {name: string}}).props.name;
  assert.equal(await greet({first_name: 'Sam', name: 'Sam Rivera'}), 'Sam');
  // No first name: the full name, then the username; a lookup that fails still greets.
  assert.equal(await greet({first_name: '  ', name: 'Sam Rivera'}), 'Sam Rivera');
  assert.equal(await greet({first_name: '', name: ''}), 'sam');
  assert.equal(await greet(null), 'sam');
  assert.equal(await greet(new Error('identity store unavailable')), 'sam');
});
test('the welcome heading puts that name in "Welcome, {name}" in every language', () => {
  const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
  const client = readFileSync(path.join(root, 'src/components/onboarding/onboarding-client.tsx'), 'utf8');
  assert.match(client, /export function OnboardingClient\(\{ name \}: \{ name: string \}\)/);
  assert.match(client, /translateInterface\("md509809659b4", \{ name \}\)/);
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${locale}.json`), 'utf8'));
    const welcome = Object.values(messages).map((group) => (group as Record<string, string>).md509809659b4).find(Boolean);
    assert.match(welcome!, /\{name\}/, locale);
  }
});
