import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { planSystemUpdates, updateSystemContainer } from '@/lib/infrastructure/system-updater';
import { assertNoCriticalIssues } from '@/lib/health/issues';
import { getAppBySystemImage } from '@/lib/apps/definitions';
import { systemUpdateIgnoredIssues } from '@/lib/apps/system-container-update';
import { withPlatformLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import type { DeploymentEvent } from '@/lib/infrastructure/types';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  try {
    const systems = await planSystemUpdates();
    return NextResponse.json({ systems, managedBy: 'control-panel' });
  } catch (error) {
    console.error('[infrastructure/system-updates] plan failed:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to plan system updates' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  let body: {
    systemId?: 'postgresql' | 'caddy' | 'pihole';
    hostIP?: string;
    adoptUntracked?: boolean;
    allowDatabaseUpdate?: boolean;
    confirmMaintenanceWindow?: boolean;
    confirmContainerName?: string;
    dryRun?: boolean;
  };

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.systemId) {
    return NextResponse.json({ error: 'Missing required field: systemId' }, { status: 400 });
  }

  const hostIP = body.hostIP || process.env.HOST_IP || '';

  if (!body.dryRun && body.systemId === 'pihole' && !hostIP) {
    return NextResponse.json(
      { error: 'hostIP is required for Pi-hole updates because its DNS proxy binds to the host IP' },
      { status: 400 },
    );
  }

  if (!body.dryRun) {
    try {
      // As the Settings → Apps update: the container's own issues (which the update may repair) and a nearly full
      // State (the containers live on Data) do not hold it; another system's issue does.
      await assertNoCriticalIssues('Pool/system operation', undefined, systemUpdateIgnoredIssues(getAppBySystemImage(body.systemId)));
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 423 },
      );
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event: DeploymentEvent) => {
        const data = `data: ${JSON.stringify(event)}\n\n`;
        try {
          controller.enqueue(encoder.encode(data));
        } catch {
          // Client may have closed the SSE stream.
        }
      };

      try {
        const update = () => updateSystemContainer(
          {
            systemId: body.systemId!,
            hostIP,
            adoptUntracked: body.adoptUntracked,
            allowDatabaseUpdate: body.allowDatabaseUpdate,
            confirmMaintenanceWindow: body.confirmMaintenanceWindow,
            confirmContainerName: body.confirmContainerName,
            dryRun: body.dryRun,
          },
          sendEvent,
        );
        // A rebuild stops and recreates a critical container: it holds the platform lifecycle, so a System update and
        // Spine's Control Panel restart wait for it instead of cutting it off midway. A dry run only plans.
        const result = body.dryRun ? await update() : await withUserOperationLockWait(() => withPlatformLifecycle(update));

        sendEvent({
          step: 0,
          totalSteps: 0,
          status: result.success ? 'success' : 'error',
          message: result.message,
          detail: JSON.stringify(result),
        });
      } catch (error) {
        sendEvent({
          step: 0,
          totalSteps: 0,
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
