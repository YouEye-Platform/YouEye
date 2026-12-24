import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { isLocalSetupHost } from '@/lib/auth/mode';
import { getIdentityConfig } from '@/lib/identity/config';
import { answerSetupHandoff } from '@/lib/identity/setup-handoff';
import { createSetupHandoff, reconcileApplianceSetupComplete, setupOwnerIsCurrent } from '@/lib/identity/store';
import { settingsService } from '@/lib/settings';
import { confirmPicksAsOwner } from '@/lib/setup/app-picks-queue';

/** The longest the hand-off waits on the picks. */
const HANDOFF_PICKS_MS = 8_000;

export async function POST(request: NextRequest) {
  const host = request.headers.get('host') || '';
  if (!isLocalSetupHost(host)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  let ownerName = '';
  const answer = await answerSetupHandoff({
    async setupOwnerId() {
      const session = await getSession();
      if (session?.authMethod !== 'setup' || !session.setupOwnerId) return null;
      // A restored backup brings its own people: a setup session from before it is nobody's here.
      if (!(await setupOwnerIsCurrent(session.setupOwnerId))) return null;
      ownerName = session.username;
      return session.setupOwnerId;
    },
    csrfValid: () => verifyCSRFToken(request.headers.get('x-csrf-token') || ''),
    setupCompleted: async () => Boolean((await settingsService.getRaw()).setup_completed),
    identityConfig: getIdentityConfig,
    async createCode(ownerId, externalUrl) {
      await reconcileApplianceSetupComplete();
      return createSetupHandoff(ownerId, externalUrl);
    },
    // The apps picked during setup that Continue never passed on: queued now, as the owner. A few seconds at most
    // (a confirm already running, a slow YouEye ID): the owner waits on this answer. A confirm cut off goes on by
    // itself; one that fails leaves the picks unconfirmed, on the setup page.
    async confirmPicks(ownerId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the picks take longer than the hand-off waits; they go on by themselves')), HANDOFF_PICKS_MS);
      });
      const confirming = confirmPicksAsOwner({ id: ownerId, username: ownerName }, { waitMs: 5_000, atDeadline: 'fail' });
      confirming.catch(() => undefined);
      try {
        await Promise.race([confirming, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  }, (error) => {
    console.error('[setup-handoff] Could not answer the hand-off:', error instanceof Error ? error.message : 'unknown error');
  }, (error) => {
    console.error('[setup-handoff] The apps picked during setup could not be queued:', error instanceof Error ? error.message : 'unknown error');
  });
  return NextResponse.json(answer.body, { status: answer.status, headers: { 'Cache-Control': 'no-store' } });
}
