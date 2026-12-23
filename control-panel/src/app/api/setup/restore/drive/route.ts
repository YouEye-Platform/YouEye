/**
 * POST /api/setup/restore/drive: reads a backup drive's recovery points back from the drive with the recovery key the
 * person typed, when the drive's list was lost or damaged (GET /api/setup/restore names those drives). The drive's
 * list is written again, and its points are answered as the setup restore offers them.
 *
 * Only during initial setup, for the claimed owner.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { spineClient } from '@/lib/spine/client';
import { validateBackupPassphrase } from '@/lib/backup/platform-backup';
import { readRecoveryPointsBack, RecoveryPointsReadBackError } from '@/lib/backup/drive-recovery-list';
import { setupRecoveryPoint } from '@/lib/setup/restore-points';

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin || !session.setupOwnerId || !session.setupSessionId) {
    return NextResponse.json({ error: 'Claimed owner access required' }, { status: 403 });
  }
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const body = await request.json().catch(() => null) as { mediaId?: unknown; passphrase?: unknown } | null;
  let passphrase: string;
  try { passphrase = validateBackupPassphrase(body?.passphrase); } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid recovery key' }, { status: 400 });
  }
  const mediaId = body?.mediaId;
  if (typeof mediaId !== 'string' || !mediaId || mediaId.length > 256) {
    return NextResponse.json({ error: 'A backup drive is required' }, { status: 400 });
  }
  try {
    if ((await spineClient.getConfig()).setup_completed === true) {
      return NextResponse.json({ error: 'Setup already completed' }, { status: 403 });
    }
    const media = (await spineClient.getBackupMedia()).media.find(item => item.id === mediaId);
    if (!media || (media.state !== 'available' && media.state !== 'ready')) {
      return NextResponse.json({ error: 'The backup drive is no longer attached', code: 'failed' }, { status: 400 });
    }
    const points = await readRecoveryPointsBack(mediaId, { passphrase });
    return NextResponse.json({
      recoveryPoints: points.map(point => setupRecoveryPoint(point, media)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    });
  } catch (error) {
    if (error instanceof RecoveryPointsReadBackError) {
      return NextResponse.json({ error: error.message, code: error.code },
        { status: error.code === 'wrong-key' ? 422 : error.code === 'busy' ? 409 : 400 });
    }
    return NextResponse.json({ error: 'The recovery points could not be read from the drive.', code: 'failed' }, { status: 400 });
  }
}
