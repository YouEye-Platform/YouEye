import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function read(path) {
  const source = readFileSync(join(root, path), 'utf8');
  return path.endsWith('/login-form.tsx') ? englishInterfaceSource(source) : source;
}

test('setup completion persists and reuses the selected TLS path', () => {
  const run = read('src/app/api/setup/run/route.ts');
  const setup = read('src/app/setup/page.tsx');
  const provisioning = read('src/components/setup/SetupProvisioning.tsx');
  const progress = read('src/lib/setup/progress.mjs');
  const complete = read('src/app/setup-complete/page.tsx');
  const settings = read('src/lib/settings/service.ts');

  assert.match(run, /tls_choice: body\.tls_choice \|\| 'selfsigned'/);
  assert.match(setup, /const SETUP_COMPLETE_PATH = '\/setup-complete'/);
  assert.match(setup, /\/api\/ping\?setup-complete-ready=/);
  assert.match(setup, /router\.replace\(SETUP_COMPLETE_PATH\)/);
  assert.match(setup, /isRestarting=\{setupRestarting\}/);
  assert.doesNotMatch(setup, /\/setup-complete\?tls=/);
  assert.match(setup, /followSetupProgress/);
  assert.match(progress, /event\.complete === true && !failure/);
  assert.match(progress, /if \(failure\) throw new SetupProgressError/);
  assert.doesNotMatch(setup, /data === '\[DONE\]'\) \{\s*setSetupComplete\(true\)/);
  assert.match(run, /if \(hasError\) \{/);
  assert.match(run, /Setup needs attention before finishing/);
  assert.match(run, /complete: false, hasErrors: true/);
  assert.match(run, /controller\.close\(\)/);
  assert.match(provisioning, /isRestarting \= false/);
  assert.match(provisioning, /restartingServerInterface/);
  assert.match(complete, /new URLSearchParams\(window\.location\.search\)\.get\('tls'\)/);
  assert.match(complete, /data\.extra\?\.tls_choice/);
  assert.match(complete, /value === 'byo-provider'/);
  assert.match(complete, /tlsChoice=\{tlsChoice\}/);
  assert.match(settings, /function flattenExtra/);
});

test('setup defers the Control Panel restart until the durable transaction is complete', () => {
  const run = read('src/app/api/setup/run/route.ts');
  const clients = read('src/lib/identity/core-clients.ts');
  const spine = read('src/lib/spine/client.ts');

  // Saving the SSO environment never restarts; Spine restarts when asked, once no app or platform work runs.
  assert.match(clients, /setControlSSO\(/);
  assert.doesNotMatch(spine, /control\/sso\?restart=/);
  assert.match(run, /markApplianceSetupComplete\([\s\S]*restartControl\(5\)[\s\S]*complete: true/);
});

test('fallback favicon is the YouEye symbol, served during initial setup', () => {
  const favicon = read('src/app/api/branding/favicon/route.ts');
  const middleware = read('src/lib/auth/setup-host-paths.ts');
  const staticFavicon = readFileSync(join(root, 'public/favicon.ico'));

  assert.match(favicon, /import \{ YOUEYE_SYMBOL_SVG \} from '@\/lib\/youeye-symbol'/);
  assert.match(favicon, /new NextResponse\(YOUEYE_SYMBOL_SVG/);
  assert.doesNotMatch(favicon, /fill="#2563eb"/);
  assert.match(middleware, /BEFORE_SETUP[\s\S]*'\/api\/branding\/favicon'/);
  assert.match(middleware, /AFTER_SETUP_READ[\s\S]*'\/api\/branding\/favicon'/);
  assert.match(middleware, /BEFORE_SETUP[\s\S]*'\/api\/dns-providers\/cloudflare\/validate'/);
  assert.ok(staticFavicon.length > 1000);
  // A static file, not an app route: Next caches app-route favicons into the installed tree.
  assert.equal(existsSync(join(root, 'src/app/favicon.ico')), false);
});

test('IP setup-complete routing uses IPv4 loopback and completed login handoff', () => {
  const middleware = read('src/proxy.ts');
  const login = read('src/components/auth/login-form.tsx');

  assert.match(middleware, /http:\/\/127\.0\.0\.1:3000\/api\/setup\/config/);
  assert.doesNotMatch(middleware, /http:\/\/localhost:3000\/api\/setup\/config/);
  assert.match(middleware, /setup completion check failed; treating setup as incomplete/);
  assert.match(login, /fetch\('\/api\/setup\/config', \{ cache: 'no-store' \}\)/);
  assert.match(login, /setupConfig\.setup_completed \? '\/setup-complete' : '\/setup'/);
});

test('PAM login tree is the default full-screen root emergency door asset', () => {
  const login = read('src/components/auth/login-form.tsx');
  const art = read('src/components/auth/root-tree-art.ts');

  assert.match(login, /useState\('root'\)/);
  assert.match(login, /username\.trim\(\) === 'root'/);
  assert.match(login, /aria-hidden="true"/);
  assert.match(login, /Enter your root password/);
  assert.match(login, /Sign in with your Linux system credentials/);
  assert.match(login, /fixed inset-0/);
  assert.match(login, /bg-black text-amber-100/);
  assert.match(login, /ROOT_TREE_ART\.join\('\\n'\)/);
  assert.doesNotMatch(login, /from '@\/components\/ui\/card'/);
  assert.doesNotMatch(login, /Local administrator/);
  assert.doesNotMatch(login, /pamHint/);
  assert.doesNotMatch(login, /placeholder=/);
  assert.match(art, /Generated offline/);
  assert.doesNotMatch(art, /\x1b\[/);
  assert.doesNotMatch(art, /from 'github.com\/Zebbeni\/ansipx'/);
});
