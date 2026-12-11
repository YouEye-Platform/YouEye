import { identityOperation } from './internal-api';
import { identityRows } from './store';

/** One round trip to YouEye ID and its database: Health's check of YouEye ID (lib/health/service.ts). */
export const identityAnswers = identityOperation('health.ping', async (): Promise<boolean> => {
  await identityRows('SELECT 1 AS ok');
  return true;
});

/** Whether YouEye ID answers within `timeoutMs` (the sign-in page asks before it sends anyone there). */
export async function identityAnswersWithin(timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([identityAnswers().then(() => true, () => false), late]);
  } finally {
    clearTimeout(timer);
  }
}
