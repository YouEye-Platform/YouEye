import { NextRequest, NextResponse } from 'next/server';
import { requestClientAddress } from '@/lib/auth/client-address';
import { isAgentRefusal, registerAgentClient } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/**
 * Dynamic client registration for AI agents (RFC 7591; lib/identity/agents.ts): a public client with return addresses
 * on the person's own computer. Registering grants nothing: the person still allows the agent on the consent page.
 */

const HEADERS = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: { ...HEADERS, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' } });
}

export async function POST(request: NextRequest) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return NextResponse.json({ error: 'invalid_client_metadata', error_description: 'Send the metadata as JSON' }, { status: 400, headers: HEADERS });
  }
  const raw = await request.text();
  if (raw.length > 16 * 1024) {
    return NextResponse.json({ error: 'invalid_client_metadata', error_description: 'Too large' }, { status: 400, headers: HEADERS });
  }
  let metadata: unknown;
  try { metadata = JSON.parse(raw); } catch { metadata = null; }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return NextResponse.json({ error: 'invalid_client_metadata', error_description: 'The metadata is a JSON object' }, { status: 400, headers: HEADERS });
  }
  try {
    // The limit of registrations an hour counts per address (the TCP peer through Caddy, never a header a client wrote).
    const from = await requestClientAddress(request.headers);
    return NextResponse.json(await registerAgentClient(metadata as Record<string, unknown>, from), { status: 201, headers: HEADERS });
  } catch (error) {
    if (!isAgentRefusal(error)) throw error;
    const status = error.code === 'temporarily_unavailable' ? 429 : 400;
    return NextResponse.json({ error: error.code, error_description: error.message }, { status, headers: HEADERS });
  }
}
