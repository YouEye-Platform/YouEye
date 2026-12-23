import { NextRequest, NextResponse } from 'next/server';
import { getIdentityConfig } from '@/lib/identity/config';
import { getClient } from '@/lib/identity/store';
import { getAppInternalIdentityBase, getClientIssuer, usesInternalIssuer } from '@/lib/identity/issuer';
import { clientCorsHeaders, clientPreflightHeaders } from '@/lib/identity/client-cors';

// Per-client OIDC discovery, SPLIT BY CHANNEL.
//   - Back-channel (issuer / token / userinfo / jwks): managed apps use logical
//     id.youeye:3002, resolved on each isolated bridge to its current gateway.
//   - Front-channel (authorize / end_session): always EXTERNAL — the browser reaches
//     the public identity domain via Caddy.
// First-party clients (youeye-control / youeye-ui) use the external base, and so does an app client with
// `public_issuer` (an OIDC client that refuses an http issuer): its issuer and every endpoint are public however the
// document is fetched.
// The back-channel follows the channel the document is fetched on: an app that reads it through the public
// identity host (a client that insists on HTTPS metadata and endpoints, e.g. Kavita's .NET client) gets
// the external endpoints. The issuer is the client's either way, since that is what its tokens carry.
// A browser-side client (Grimmory's web app) reads the document from the app's own address: CORS for the client's
// registered redirect origins (client-cors.ts).
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ clientId: string }> },
) {
  const { clientId } = await params;
  const client = await getClient(clientId);
  if (!client) {
    return NextResponse.json({ error: 'unknown_client' }, { status: 404, headers: { Vary: 'Origin' } });
  }
  const config = await getIdentityConfig();
  const viaPublicHost = (request.headers.get('host') || '').toLowerCase() === new URL(config.externalUrl).host.toLowerCase();
  const internalBase = viaPublicHost || !await usesInternalIssuer(clientId, client) ? null : getAppInternalIdentityBase(clientId);
  const backChannel = internalBase || config.externalUrl;
  return NextResponse.json({
    issuer: await getClientIssuer(clientId, client),
    authorization_endpoint: `${config.externalUrl}/application/o/authorize/`,
    end_session_endpoint: `${config.externalUrl}/application/o/${clientId}/end-session/`,
    revocation_endpoint: `${backChannel}/application/o/revoke`,
    ...(client.backchannel_logout_uri ? {
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    } : {}),
    token_endpoint: `${backChannel}/application/o/token`,
    userinfo_endpoint: `${backChannel}/application/o/userinfo`,
    jwks_uri: `${backChannel}/oauth/jwks`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: client.scopes,
    token_endpoint_auth_methods_supported: client.client_secret
      ? ['client_secret_basic', 'client_secret_post'] : ['none'],
    revocation_endpoint_auth_methods_supported: client.client_secret
      ? ['client_secret_basic', 'client_secret_post'] : ['none'],
  }, { headers: clientCorsHeaders(request.headers.get('origin'), client.redirect_uris || []) });
}

/** A browser's preflight for the document: answered for the client's own redirect origins only. */
export async function OPTIONS(
  request: NextRequest,
  { params }: { params: Promise<{ clientId: string }> },
) {
  const { clientId } = await params;
  const client = await getClient(clientId);
  return new NextResponse(null, {
    status: 204,
    headers: clientPreflightHeaders(request.headers.get('origin'), client?.redirect_uris || []),
  });
}
