/**
 * The box's GPUs (`GET /1.0/resources`): `[{ vendor, driver, pci, render, product?, supported, used }]`, the one apps
 * use marked `used`; `[]` when the box has none. `?with=memory`: `{ gpus: [...], memoryMiB }` instead, the box's memory
 * too (null when Incus did not say), for the install dialog's line on what stays on the processor of a small box
 * (`gpu.memory`). Read again on every call. Administrators only.
 */

import { NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { readHostGpus } from '@/lib/market/gpu';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  try {
    const state = await readHostGpus({ refresh: true });
    const gpus = state.gpus.map((gpu) => ({ ...gpu, used: state.chosen?.pci === gpu.pci }));
    const withMemory = new URL(request.url).searchParams.get('with') === 'memory';
    return NextResponse.json(withMemory ? { gpus, memoryMiB: state.memoryMiB } : gpus, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'The box could not read its GPUs; try again in a moment.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}
