/**
 * The dashboard's view of Drive's pages (`PUT /api/ui-bridge/drive`): the keeper tells it after each pass whether the
 * pages are set up (their address, or none), whose they are (the YouEye ID subjects of the people in Drive's config)
 * and the SHA-256 of the key Drive's server shows to read a person's header. The dashboard uses it for Drive's widget,
 * the app drawer and the header Drive's pages show.
 */
import { readFile } from 'node:fs/promises';
import type { DriveDashboardPages } from './keeper';

const TOKEN_FILE = '/etc/youeye/ui-bridge-token';

export async function pushDrivePagesToUI(pages: DriveDashboardPages): Promise<void> {
  const token = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
  if (!token) throw new Error('the dashboard bridge token is not there yet');
  const { getSystemStaticIP } = await import('@/lib/incus/static-ips');
  const address = await getSystemStaticIP('youeye-ui');
  if (!address) throw new Error('the dashboard\'s address could not be read');
  let response: Response;
  try {
    response = await fetch(`http://${address}:3000/api/ui-bridge/drive`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-UI-Bridge-Token': token },
      body: JSON.stringify(pages),
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    });
  } catch {
    throw new Error('the dashboard did not answer');
  }
  if (!response.ok) {
    const answer = await response.json().catch(() => null) as { error?: unknown } | null;
    throw new Error(`the dashboard answered ${response.status}${typeof answer?.error === 'string' ? `: ${answer.error}` : ''}`);
  }
}
