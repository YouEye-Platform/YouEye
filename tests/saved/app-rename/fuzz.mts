/**
 * Differential fuzz of the address change (a rename renders every app again): random templates, credentials, site
 * names, domain pairs, sign-in modes and interruptions. Each case installs, renames (maybe interrupted, then retried),
 * runs again and puts the old names back. The renamed app must equal what an install on the new names renders with
 * the same stored values (the oracle in the fixture), a second run must change nothing, and the way back must give the
 * installed state exactly. With RENAME_BASE_ENGINE (another commit's control-panel/src/lib/reconfigure/index.ts),
 * every case also runs on that engine and each step's outcome must be the same on both.
 *
 * Run from control-panel: node --import tsx ../tests/saved/<plan>/fuzz.mts [cases] [seed]
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { box, holdsCurrentNames, type Case } from '../../../control-panel/tests/fixtures/rename-box';

const total = Number(process.argv[2] ?? 500);
let seed = Number(process.argv[3] ?? 664);
const baseEngine = process.env.RENAME_BASE_ENGINE;
const headEngine = process.env.RENAME_ENGINE_SOURCE;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
const DOMAINS: Array<[string, string]> = [['first.test', 'next.test'], ['first.test', 'new.first.test'], ['new.first.test', 'first.test'],
  ['box.lan', 'box.example.org'], ['a.b.c.test', 'b.c.test'], ['home.test', 'home.test.example']];
const CHARS = ['a', 'Z', '0', ' ', ':', '=', '#', '{', '}', '$', "'", '"', '/', '?', '&', '@', '.', '-', '_', '\\', '家', 'Ü', '✓', 'Д', '%'];
const word = (n: number, extra: string[] = []) => Array.from({ length: n }, () => pick([...CHARS, ...extra])).join('');
const BASE_REFS = ['${app.url}', '${app.fqdn}', '${app.subdomain}', '${app.id}', '${platform.domain}', '${platform.site_name}',
  '${platform.locale}', '${secret.password}', '${credential.signin.username}', '${identity.external_url}', '${identity.name}'];
const SSO_REFS = ['${sso.callback_url}', '${sso.issuer}', '${sso.authorize_url}', '${sso.logout_url}', '${sso.client_id}', '${sso.client_secret}'];

function template(c: Case): string {
  const refs = [...BASE_REFS, ...(c.sso === 'none' ? [] : SSO_REFS)];
  const literals = [':', '=', '#', ' ', '/', '?x=', '@', '"', "'", '{', '}', ',', c.oldDomain, c.newDomain, `https://${c.oldDomain}`, '.', '-'];
  for (;;) {
    const text = Array.from({ length: 1 + Math.floor(rand() * 6) }, () => rand() < 0.55 ? pick(refs) : pick(literals)).join('');
    // A literal `$` before `{` would make a reference the format refuses.
    if (!/\$\{/.test(text.replace(/\$\{[a-z_.]+\}/g, ''))) return text;
  }
}

type Plan = { c: Case; interrupt: number; container: number };

/** One case on one engine: each step's outcome (its error or the app's state), with the oracle's checks when `check`. */
async function run({ c, interrupt, container }: Plan, engine: string | undefined, check: boolean) {
  if (engine) process.env.RENAME_ENGINE_SOURCE = engine; else delete process.env.RENAME_ENGINE_SOURCE;
  const trace: unknown[] = [];
  const b = box(structuredClone(c));
  const step = async (name: string, work: () => Promise<unknown>) => {
    const error = await work().then(() => undefined, (failure: unknown) => String(failure instanceof Error ? failure.message : failure));
    trace.push({ step: name, error, domain: b.meta.domain, state: b.state() });
    return error;
  };
  await step('install', () => b.install());
  // The check a change runs before it moves anything passes for every app the oracle can render (when the engine has it).
  if (check && /function renamePreflight\(/.test(readFileSync(engine || join(import.meta.dirname, '../../../control-panel/src/lib/reconfigure/index.ts'), 'utf8'))) {
    assert.equal((await b.preflight()).error, undefined, 'the check before the change passes');
  }
  const installed = b.state();
  const containers = b.meta.containers.map(entry => entry.containerName);
  if (interrupt < 0.4) {
    b.refuse.envOf = containers[container % containers.length];
    if (b.meta.containers.find(entry => entry.containerName === b.refuse.envOf)?.type === 'lxd') b.refuse.fileOf = b.refuse.envOf;
    await step('interrupted in an env write', () => b.rename(c.oldDomain, c.newDomain, c.newSite));
  } else if (interrupt < 0.7) {
    b.refuse.fileOf = b.primary();
    await step('interrupted in a file write', () => b.rename(c.oldDomain, c.newDomain, c.newSite));
  }
  b.refuse.envOf = b.refuse.fileOf = '';
  const renameError = await step('renamed', () => b.rename(c.oldDomain, c.newDomain, c.newSite));
  if (check) {
    assert.equal(renameError, undefined, 'the retried rename finishes');
    await holdsCurrentNames(b, c, c.newDomain, 'renamed');
  }
  const renamed = b.state();
  await step('run again', () => b.rename(c.oldDomain, c.newDomain, c.newSite));
  if (check) assert.deepEqual(b.state(), renamed, 'a second run changes nothing');
  await step('put back', () => b.rename(c.newDomain, c.oldDomain, c.oldSite));
  if (check) {
    await holdsCurrentNames(b, c, c.oldDomain, 'put back');
    assert.deepEqual(b.state(), installed, 'put back exactly as installed');
  }
  return trace;
}

const failures: Array<{ case: Case; error: string }> = [];
let differences = 0;
for (let n = 0; n < total; n++) {
  const [oldDomain, newDomain] = pick(DOMAINS);
  const password = word(1 + Math.floor(rand() * 10), [oldDomain, newDomain, `https://demo.${oldDomain}`, `.${newDomain}`]);
  const c: Case = {
    oldDomain, newDomain, password: password.trim() || 'pw', username: word(1 + Math.floor(rand() * 6), [oldDomain, newDomain, '@']).trim() || 'u',
    oldSite: word(1 + Math.floor(rand() * 8), [oldDomain]).trim() || 'Home', newSite: word(1 + Math.floor(rand() * 8), [newDomain, oldDomain]).trim() || 'Family',
    sso: pick(['on', 'off', 'none'] as const), native: rand() < 0.3, subdomain: pick(['demo', 'new', 'first']),
  };
  c.env = Object.fromEntries(Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, i) => [`FUZZ_${i}`, template(c)]));
  c.file = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, i) => `fuzz_${i}: ${template(c)}`);
  const plan: Plan = { c, interrupt: rand(), container: Math.floor(rand() * 4) };
  let head: unknown[];
  try {
    head = await run(plan, headEngine, true);
  } catch (error) {
    failures.push({ case: c, error: error instanceof Error ? error.message.slice(0, 600) : String(error) });
    continue;
  }
  if (baseEngine) {
    const base = await run(plan, baseEngine, false);
    try {
      assert.deepEqual(head, base);
    } catch (error) {
      differences++;
      failures.push({ case: c, error: `differs from the base engine: ${error instanceof Error ? error.message.slice(0, 600) : String(error)}` });
    }
  }
}
console.log(`fuzz: ${total} cases, ${failures.length - differences} failed the oracle, ${differences} differ from the base engine${baseEngine ? '' : ' (none given)'}`);
for (const failure of failures.slice(0, 5)) console.log(JSON.stringify(failure));
process.exit(failures.length ? 1 : 0);
