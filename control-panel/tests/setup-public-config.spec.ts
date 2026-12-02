/**
 * GET /api/setup/config is public (the sign-in page, the proxy, the setup-complete hand-off), and before 0.6.21 it
 * answered the whole youeye.yaml to anyone: SMTP host and user, DNS provider ids, TLS metadata, step errors, the app
 * network pools. Without an admin session it now answers only what those pages read.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { PUBLIC_SETUP_CONFIG_FIELDS, publicSetupConfig } from '../src/lib/setup/public-config';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

const FULL = {
  site_name: 'Example', domain: 'example.test', subdomains: { control: 'control', identity: 'id' }, setup_completed: true,
  language: 'en', identity: { name: 'Example ID', provider: 'youeye-id' }, tls_choice: 'selfsigned',
  smtp_host: 'smtp.example.test', smtp_port: 587, smtp_username: 'owner@example.test', smtp_from: 'box@example.test',
  dns_provider: { cloudflare: { zone_id: 'zone', account_id: 'account' } }, tls: { issuer: 'internal', expires: 'x' },
  setup_steps: { caddy: { status: 'error', error: 'connect ECONNREFUSED 10.23.221.13:2019' } },
  app_network: { pools: ['10.76.0.0/16'] }, extra: { tls_choice: 'selfsigned', secret_thing: 'x' },
};

test('the public fields are exactly what the sign-in, setup-complete and header pages read', () => {
  assert.deepEqual([...PUBLIC_SETUP_CONFIG_FIELDS], ['setup_completed', 'site_name', 'domain', 'language', 'tls_choice']);
  assert.deepEqual(publicSetupConfig(FULL),
    { setup_completed: true, site_name: 'Example', domain: 'example.test', language: 'en', tls_choice: 'selfsigned' });
  // Before setup: whatever is set, and setup_completed always a boolean.
  assert.deepEqual(publicSetupConfig({ site_name: 'YouEye', extra: { tls_choice: 'yen' } }),
    { site_name: 'YouEye', tls_choice: 'yen', setup_completed: false });
});

test('without an admin session the route shows no SMTP, DNS provider, TLS, step or app network fields', async () => {
  const { settingsService } = await import('../src/lib/settings');
  const saved = settingsService.getRaw;
  (settingsService as any).getRaw = async () => FULL;
  try {
    const { GET } = await import('../src/app/api/setup/config/route');
    // Outside a request there is no session (getSession cannot read cookies): the anonymous answer.
    const { NextRequest } = await import('next/server');
    const response = await GET(new NextRequest('http://10.45.18.16:3000/api/setup/config'));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ['domain', 'language', 'setup_completed', 'site_name', 'tls_choice']);
    for (const text of ['smtp', 'dns_provider', 'app_network', 'setup_steps', 'ECONNREFUSED', 'zone']) {
      assert.doesNotMatch(JSON.stringify(body), new RegExp(text), text);
    }
  } finally {
    (settingsService as any).getRaw = saved;
  }
});

test('an admin session (setup\'s own and the CLI token included) gets the whole config', () => {
  const source = readFileSync(join(root, 'src/app/api/setup/config/route.ts'), 'utf8');
  assert.match(source, /session\?\.isAdmin \? config : publicSetupConfig\(config\)/);
  // Every reader of more than the public fields runs with an admin session: the setup wizard (setup session) and
  // Settings → General. The sign-in form and the hand-off page read only public fields.
  const login = readFileSync(join(root, 'src/components/auth/login-form.tsx'), 'utf8');
  assert.match(login, /setupConfig\.setup_completed/);
  const handoff = readFileSync(join(root, 'src/app/setup-complete/page.tsx'), 'utf8');
  for (const field of handoff.matchAll(/(?:config\?|data)\.(\w+)/g)) {
    if (field[1] === 'extra') continue;
    assert.ok((PUBLIC_SETUP_CONFIG_FIELDS as readonly string[]).includes(field[1]), `setup-complete reads ${field[1]}`);
  }
});
