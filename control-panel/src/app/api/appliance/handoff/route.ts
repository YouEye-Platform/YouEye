import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { isLocalSetupHost } from '@/lib/auth/mode';
import { getIdentityConfig } from '@/lib/identity/config';
import { answerSetupHandoff } from '@/lib/identity/setup-handoff';
import { createSetupHandoff, reconcileApplianceSetupComplete } from '@/lib/identity/store';
import { settingsService } from '@/lib/settings';

export async function POST(request: NextRequest) {
  const host = request.headers.get('host') || '';
  if (!isLocalSetupHost(host)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const answer = await answerSetupHandoff({
    async setupOwnerId() {
      const session = await getSession();
      return session?.authMethod === 'setup' && session.setupOwnerId ? session.setupOwnerId : null;
    },
    csrfValid: () => verifyCSRFToken(request.headers.get('x-csrf-token') || ''),
    setupCompleted: async () => Boolean((await settingsService.getRaw()).setup_completed),
    identityConfig: getIdentityConfig,
    async createCode(ownerId, externalUrl) {
      await reconcileApplianceSetupComplete();
      return createSetupHandoff(ownerId, externalUrl);
    },
  }, (error) => {
    console.error('[setup-handoff] Could not answer the hand-off:', error instanceof Error ? error.message : 'unknown error');
  });
  return NextResponse.json(answer.body, { status: answer.status, headers: { 'Cache-Control': 'no-store' } });
}
