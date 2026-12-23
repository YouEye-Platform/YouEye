/**
 * POST /api/internal/agent-admin/<action>
 *
 * The agent door: youeye-api's only way into the Control Panel, for an admin's AI agent that holds Manage the box
 * (docs/youeye-api.md, "Managing the box"). The door checks who knocks (lib/agents/door.ts: the container network,
 * youeye-api's address and key, the agent's home-network address, its credential, the admin and the scope, each time),
 * then runs one action of the fixed list (lib/agents/admin-actions.ts) as that admin. Anything else gets 404.
 */
import { NextRequest, NextResponse } from 'next/server';
import { openAgentDoor } from '@/lib/agents/door';
import { AGENT_ACTIONS, AgentActionRefusal } from '@/lib/agents/admin-actions';
import { isBoxManageTool } from '@/lib/agents/box-manage-tools';
import { AgentRequestRefusal } from '@/lib/agents/requests';
import { actAsAgentAdmin } from '@/lib/auth/agent-session';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { lifecycleRefusalResponse, queueStoppedResponse } from '@/lib/http/lifecycle-busy';

export const dynamic = 'force-dynamic';

/**
 * The largest body an action takes: youeye-api's limit for an agent managing the box. A draft at DRAFT_LIMITS fits when
 * sent as UTF-8 JSON (21 texts of 256 KiB, about 5.3 MiB); one written out as \u escapes may not, and is refused here.
 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function answer(status: number, code: string, error: string): NextResponse {
  return NextResponse.json({ error, code }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function readArgs(request: NextRequest): Promise<Record<string, unknown> | NextResponse> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return answer(413, 'too_large', 'The request is too large');
  const text = await request.text().catch(() => null);
  if (text === null) return answer(400, 'invalid_body', 'The request body could not be read');
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return answer(413, 'too_large', 'The request is too large');
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* answered below */ }
  return answer(400, 'invalid_body', 'The arguments must be a JSON object');
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  let opened: Awaited<ReturnType<typeof openAgentDoor>>;
  try {
    opened = await openAgentDoor(request);
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    console.error('[agent-door] Checking a caller failed:', error instanceof Error ? error.message : error);
    return answer(500, 'internal', 'The agent door failed');
  }
  if ('refusal' in opened) return answer(opened.refusal.status, opened.refusal.code, opened.refusal.error);

  const { action: name } = await params;
  const action = isBoxManageTool(name) && Object.hasOwn(AGENT_ACTIONS, name) ? AGENT_ACTIONS[name] : undefined;
  if (!action) return answer(404, 'unknown_action', 'No such action');
  const args = await readArgs(request);
  if (args instanceof NextResponse) return args;

  const { caller } = opened;
  const admin = { userId: caller.subject, username: caller.username };
  try {
    const result = await actAsAgentAdmin(admin, () => action(args, { caller, admin }));
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AgentActionRefusal) return answer(error.status, error.code, error.message);
    if (error instanceof AgentRequestRefusal) return answer(error.code === 'not_found' ? 404 : 409, error.code, error.message);
    // YouEye ID not answering, the app queue stopped, the platform busy: their own status, code and words.
    const known = identityUnavailableResponse(error) ?? queueStoppedResponse(error) ?? lifecycleRefusalResponse(error);
    if (known) return known;
    console.error(`[agent-door] ${name} failed:`, error instanceof Error ? error.message : error);
    return answer(500, 'internal', `${name} failed on the box; its logs say why`);
  }
}
