import { NextRequest, NextResponse } from 'next/server';
import { agentSite, exchangeAgentCode, isAgentClientId, refreshAgentToken } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/**
 * AI agents' token endpoint (lib/identity/agents.ts): public clients (no secret), the authorization_code grant with
 * its PKCE verifier, and the refresh_token grant. Answers are JSON (RFC 6749 5.1, 5.2), never cached. Agents that run
 * in a browser may call it from any origin: it takes no cookie.
 */

const HEADERS = { 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Access-Control-Allow-Origin': '*' };

function refuse(error: string, status = 400, description?: string): NextResponse {
  return NextResponse.json({ error, ...(description ? { error_description: description } : {}) }, { status, headers: HEADERS });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { ...HEADERS, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' } });
}

export async function POST(request: NextRequest) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return refuse('invalid_request', 400, 'Send the form as application/x-www-form-urlencoded');
  }
  const form = new URLSearchParams(await request.text());
  if (request.headers.get('authorization') || form.get('client_secret')) {
    return refuse('invalid_client', 401, 'Agents are public clients: send client_id only');
  }
  const clientId = form.get('client_id') || '';
  if (!isAgentClientId(clientId)) return refuse('invalid_client', 401);
  const resource = form.getAll('resource');
  if (resource.length > 1) return refuse('invalid_target');
  // Another resource than this box's /mcp is invalid_target (RFC 8707 2.2), before a code or refresh token is used.
  if (resource.length === 1) {
    const site = await agentSite();
    if (resource[0].replace(/\/$/, '') !== site.resource) return refuse('invalid_target', 400, `This box's agent address is ${site.resource}`);
  }
  const grantType = form.get('grant_type');
  if (grantType === 'authorization_code') {
    const tokens = await exchangeAgentCode({
      code: form.get('code') || '', clientId, redirectUri: form.get('redirect_uri') || '',
      codeVerifier: form.get('code_verifier') || '', resource: resource[0]?.replace(/\/$/, '') || null,
    });
    return tokens ? NextResponse.json(tokens, { headers: HEADERS }) : refuse('invalid_grant');
  }
  if (grantType === 'refresh_token') {
    const tokens = await refreshAgentToken({
      refreshToken: form.get('refresh_token') || '', clientId, resource: resource[0]?.replace(/\/$/, '') || null,
    });
    return tokens ? NextResponse.json(tokens, { headers: HEADERS }) : refuse('invalid_grant');
  }
  return refuse('unsupported_grant_type');
}
