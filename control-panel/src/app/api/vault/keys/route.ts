import { NextResponse } from 'next/server';
import { vaultStore } from '@/lib/vault/store';
import { appKeyRows, installedAppsWithManifests } from '@/lib/vault/rows';
import { keysAnswer, keysPerson } from '@/lib/vault/http';

export const dynamic = 'force-dynamic';

/** The signed-in person's App keys rows (Settings → Keys and access). Keys themselves never leave the box. */
export async function GET() {
  return keysAnswer(async () => {
    const person = await keysPerson();
    if (!person) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rows = appKeyRows(await installedAppsWithManifests(), await vaultStore().personEntries(person));
    return NextResponse.json({ apps: rows }, { headers: { 'Cache-Control': 'no-store' } });
  });
}
