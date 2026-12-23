import { NextResponse } from 'next/server';
import { ADMIN_OFFERED_AGENT_SCOPES, OFFERED_AGENT_SCOPES, agentSite } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/**
 * YouEye ID's authorization server metadata for AI agents (RFC 8414), found from youeye-api's protected-resource
 * metadata (`authorization_servers`). Apps keep signing in through their own OpenID discovery documents.
 */
export async function GET() {
  const site = await agentSite();
  const issuer = site.issuer;
  return NextResponse.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/agent/authorize`,
    token_endpoint: `${issuer}/oauth/agent/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    // An admin-only scope is listed too: the consent page offers it to admins only, apart and unticked.
    scopes_supported: [...OFFERED_AGENT_SCOPES, ...ADMIN_OFFERED_AGENT_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    resource_indicators_supported: true,
  }, { headers: { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' } });
}
