import { NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { settingsService } from '@/lib/settings';
import { spineClient } from '@/lib/spine/client';
import {
  configureControlPanelIdentitySSO,
  configureUIIdentitySSO,
} from '@/lib/identity/core-clients';

async function getExistingUIJwtSecret(): Promise<string | undefined> {
  try {
    const { readFile } = await import('fs/promises');
    const content = await readFile('/var/lib/youeye/ui/.env', 'utf-8');
    // As Spine writes it (values in single quotes once Spine rewrote the file), or bare.
    const { parseSavedEnv } = await import('@/lib/infrastructure/ui-configuration');
    const secret = parseSavedEnv(content).find(([key]) => key === 'JWT_SECRET')?.[1];
    if (secret !== undefined) return secret || undefined;
  } catch {
    // Missing UI env means this is a first-time configuration.
  }
  return undefined;
}

export async function POST(request: Request) {
  // It rewrites the Control Panel's and the dashboard's sign-in clients and restarts the Control Panel: an admin's
  // request with the session's CSRF token (or the CLI token), like the other identity changes.
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  const raw = await settingsService.getRaw();
  const domain = raw.domain;
  if (!domain) {
    return NextResponse.json({ error: 'Platform domain is not configured' }, { status: 400 });
  }
  const subdomains = raw.subdomains || {};
  const controlSub = subdomains.control || 'control';
  const uiSub = subdomains.ui || '';
  const controlExternalUrl = `https://${controlSub}.${domain}`;
  const uiExternalUrl = `https://${uiSub ? `${uiSub}.` : ''}${domain}`;

  const controlClient = await configureControlPanelIdentitySSO({
    controlExternalUrl,
    settingsExternalUrl: `https://${domain}/settings`,
  });

  const status = await spineClient.status();
  let uiClient: { clientId: string; clientSecret: string } | null = null;
  if (status.ui?.installed) {
    const pgCreds = await spineClient.getPostgresCredentials();
    const databaseUrl = `postgresql://${pgCreds.user}:${encodeURIComponent(pgCreds.password)}@${pgCreds.host}:${pgCreds.port}/youeye_ui`;
    uiClient = await configureUIIdentitySSO({
      uiExternalUrl,
      databaseUrl,
      jwtSecret: await getExistingUIJwtSecret(),
    });
  }

  await spineClient.restartControl(5);
  return NextResponse.json({
    ok: true,
    identity: 'youeye-id',
    control: {
      clientId: controlClient.clientId,
      externalUrl: controlExternalUrl,
      settingsUrl: `https://${domain}/settings`,
    },
    ui: uiClient ? {
      clientId: uiClient.clientId,
      externalUrl: uiExternalUrl,
    } : null,
  });
}
