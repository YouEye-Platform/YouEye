/**
 * Manifest URL Validation Endpoint
 *
 * POST /api/market/validate-url
 * Body: { manifestUrl: string, addToMarket?, allowSetup?, homeNetworkAddress? }
 *
 * Fetches a YAML manifest from a URL, validates it against the schema,
 * and returns the parsed manifest or validation errors.
 *
 * Security:
 *   - HTTPS only (no http://, file://, etc.)
 *   - SSRF prevention: public addresses only (url-app.ts). `homeNetworkAddress: true` (the owner typed the address
 *     and says it is on their home network; needs the CSRF token or the CLI token) also allows a private home or VPN
 *     address, never one of the box's own networks; an app added so remembers it for its updates
 *   - Max response size: 1MB
 *   - Timeout: 5 seconds
 *   - Safe YAML parsing (no executable content)
 */

import { NextRequest, NextResponse } from 'next/server';
import type { AppManifest, MarketApp } from '@/lib/market/types';
import { fetchUrlApp, resolveAppManifestUrl, UrlAppError, validateAppUrl } from '@/lib/market/url-app';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { saveDirectMarketApp } from '@/lib/market/direct-apps';
import { inputPrompt } from '@/lib/market/app-format/inputs';
import { signsOutWithAccount } from '@/lib/market/signs-out';

export const dynamic = 'force-dynamic';

/**
 * Convert a parsed manifest to a MarketApp preview for the UI.
 */
function manifestToPreview(manifest: AppManifest): MarketApp {
  return {
    id: manifest.metadata.id,
    name: manifest.metadata.name,
    description: manifest.metadata.description,
    icon: manifest.metadata.icon,
    iconUrl: manifest.metadata.iconUrl,
    // Nobody checked its picture for dark mode.
    iconDarkUrl: 'tile',
    category: manifest.metadata.category,
    integration: manifest.integration,
    version: manifest.version,
    defaultSubdomain: manifest.metadata.defaultSubdomain,
    supportsSSO: !!manifest.sso,
    signsOutWithAccount: signsOutWithAccount(manifest),
    // The values the owner types at install (`inputs:`), for the dialog.
    ...(manifest.inputs?.length ? { inputs: manifest.inputs.map(inputPrompt) } : {}),
    website: manifest.metadata.website,
    tags: manifest.metadata.tags,
    detail: manifest.detail ? {
      longDescription: manifest.detail.longDescription,
      screenshots: manifest.detail.screenshots.map((s) => ({
        url: s.path,
        caption: s.caption,
      })),
    } : undefined,
  };
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  let body: { manifestUrl?: string; addToMarket?: boolean; allowSetup?: boolean; homeNetworkAddress?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { valid: false, errors: ['Invalid JSON body'] },
      { status: 400 }
    );
  }

  const { manifestUrl } = body;
  if (!manifestUrl || typeof manifestUrl !== 'string') {
    return NextResponse.json(
      { valid: false, errors: ['manifestUrl is required'] },
      { status: 400 }
    );
  }

  if (body.homeNetworkAddress !== undefined && typeof body.homeNetworkAddress !== 'boolean') {
    return NextResponse.json({ valid: false, errors: ['homeNetworkAddress must be true or false'] }, { status: 400 });
  }
  const scope = { homeNetwork: body.homeNetworkAddress === true };
  // An address on the home network is read only for the owner's own request: the dialog's (with its CSRF token) or the CLI's.
  if (scope.homeNetwork && !await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return NextResponse.json({ valid: false, errors: ['Invalid CSRF token'] }, { status: 403 });
  }

  // A repository address stands for its youeye-app.yaml (resolveAppManifestUrl).
  const resolvedUrl = resolveAppManifestUrl(manifestUrl, scope);

  // Step 1: Validate URL safety
  const urlError = validateAppUrl(resolvedUrl, scope);
  if (urlError) {
    return NextResponse.json(
      { valid: false, errors: [urlError] },
      { status: 400 }
    );
  }

  // Step 2: Fetch and parse the app (manifest + setup files) with the one app-format parser
  let manifest: AppManifest;
  try {
    manifest = await fetchUrlApp(resolvedUrl, undefined, scope);
  } catch (error) {
    const errors = error instanceof UrlAppError
      ? (error.details.length ? error.details : [error.message])
      : ['Failed to fetch manifest'];
    return NextResponse.json({ valid: false, errors }, { status: 400 });
  }

  // Step 3: an app with setup files runs them inside its containers; it is only accepted
  // with an explicit approval (the CLI's --allow-setup, the dialog's checkbox).
  if (manifest.setups.length > 0 && body.allowSetup !== true) {
    return NextResponse.json({
      valid: false,
      setupApprovalRequired: true,
      errors: ['This app runs setup files inside its containers; confirm them before adding it (allowSetup)'],
      setups: manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
    }, { status: 400 });
  }

  // Step 4: Return validated manifest preview
  const preview = manifestToPreview(manifest);
  const directEntry = body.addToMarket
    ? await saveDirectMarketApp({ manifestUrl: resolvedUrl, manifest, homeNetworkAddress: scope.homeNetwork })
    : null;

  // Log the URL install attempt for audit
  console.log(`[Market] Manifest validated from URL${scope.homeNetwork ? ' on the home network' : ''}: ${resolvedUrl} — app: ${manifest.metadata.id} v${manifest.version || 'unknown'}`);

  return NextResponse.json({
    valid: true,
    manifest: preview,
    sourceId: directEntry?.sourceId,
    appId: directEntry?.manifest.metadata.id,
    href: directEntry
      ? `/market/${encodeURIComponent(directEntry.manifest.metadata.id)}?source=${encodeURIComponent(directEntry.sourceId)}`
      : undefined,
    capabilities: {
      sso: !!manifest.sso,
      sharedPostgres: manifest.database?.mode === 'shared',
      containers: manifest.containers.length,
      notifications: manifest.capabilities?.notifications,
      smtp: manifest.capabilities?.smtp,
      setups: manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
    },
  });
}
