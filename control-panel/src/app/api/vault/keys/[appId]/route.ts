import { NextRequest, NextResponse } from 'next/server';
import { addPersonKey, makePersonKey, removePersonKey } from '@/lib/vault/keys';
import { checkCsrf, keysAnswer, keysPerson } from '@/lib/vault/http';
import { isVaultAppId } from '@/lib/vault/store';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ appId: string }> };

/** Every change: the person, the CSRF token, an app id. */
async function guarded(request: NextRequest, { params }: Params, work: (appId: string, person: string) => Promise<NextResponse>) {
  return keysAnswer(async () => {
    const person = await keysPerson();
    if (!person) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!await checkCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    const { appId } = await params;
    if (!isVaultAppId(appId)) return NextResponse.json({ error: 'not_installed', message: 'No such app' }, { status: 404 });
    return work(appId, person);
  });
}

/**
 * The person's connections to the app that use their key (or waited for it) run their files again, after the answer
 * (a connect file can take minutes): a new, replaced or removed key leaves them holding the old one. Each records how
 * it went, shown in Settings → Apps → Connections (after a removal, one that finds no key says it needs one).
 */
function setUpConnections(appId: string, person: string): void {
  void import('@/lib/bridges/connection-keys')
    .then(({ rewireAfterKey }) => rewireAfterKey(appId, person))
    .catch((error) => console.warn(`[app-keys] ${appId}: connections that use the key were not set up again: ${error instanceof Error ? error.message : String(error)}`));
}

/** "Make key", "Make a new one": YouEye makes the person's key with the app's api-user file. */
export async function POST(request: NextRequest, context: Params) {
  return guarded(request, context, async (appId, person) => {
    const entry = await makePersonKey(appId, person);
    setUpConnections(appId, person);
    return NextResponse.json({ made: true, createdAt: entry.created_at });
  });
}

/** "Add key", "Replace": a key the person made in the app (`{ key }`), tried on the app's check path first. */
export async function PUT(request: NextRequest, context: Params) {
  return guarded(request, context, async (appId, person) => {
    const body = await request.json().catch(() => null) as { key?: unknown } | null;
    if (!body || typeof body.key !== 'string') return NextResponse.json({ error: 'refused', message: 'Paste the key' }, { status: 400 });
    const added = await addPersonKey(appId, person, body.key);
    setUpConnections(appId, person);
    return NextResponse.json({ added: true, createdAt: added.entry.created_at, ...(added.unchecked ? { unchecked: added.unchecked } : {}) });
  });
}

/** "Remove": the key goes from the vault, and from the app when YouEye made it. */
export async function DELETE(request: NextRequest, context: Params) {
  return guarded(request, context, async (appId, person) => {
    await removePersonKey(appId, person);
    setUpConnections(appId, person);
    return NextResponse.json({ removed: true });
  });
}
