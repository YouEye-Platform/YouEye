/**
 * The dashboard's server name. The dashboard keeps its own copy of the name and title style in the UI
 * database (`system_settings`); YouEye ID, the apps and the CLI read `youeye.yaml`. Every write of the name from the
 * Control Panel (reconfigure, setup's older body without a Title Studio design) goes through the UI's branding bridge,
 * as setup's Title Studio save and the Title Studio page do: a parameterized write that also keeps the saved Title
 * Studio design's name (and its rendered title) in step. A failure is an error for the caller, never "done".
 *
 * It replaced a psql command built with only `"` escaped: a name with a `'` (`Bob's Box`) broke the SQL, psql's exit
 * was not checked and the step said "UI branding updated" while the dashboard kept the old name.
 */
import { readFile } from 'node:fs/promises';

const TOKEN_FILE = '/etc/youeye/ui-bridge-token';

/** What the bridge answers for the branding (`GET`/`PUT /api/ui-bridge/branding`), as far as this module reads it. */
export interface UIBranding {
  site_name?: unknown;
  site_name_style?: unknown;
}

/** The UI's branding bridge; tests replace it. Each call throws a `UIBridgeError` when it gets no good answer. */
export interface UIBrandingBridge {
  get(): Promise<UIBranding>;
  put(body: Record<string, unknown>): Promise<UIBranding>;
}

/** A bridge call that failed: `status` is the HTTP status, or 0 when the UI could not be reached at all. */
export class UIBridgeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'UIBridgeError';
  }
}

async function bridgeCall(method: 'GET' | 'PUT', body?: Record<string, unknown>): Promise<UIBranding> {
  const token = (await readFile(TOKEN_FILE, 'utf8').catch(() => '')).trim();
  if (!token) throw new UIBridgeError('the dashboard bridge token is not there yet', 0);
  const { getContainerIP } = await import('@/lib/incus/container-ip');
  const address = await getContainerIP('youeye-ui').catch(() => null);
  if (!address) throw new UIBridgeError('the dashboard container has no address', 0);
  let response: Response;
  try {
    response = await fetch(`http://${address}:3000/api/ui-bridge/branding`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-UI-Bridge-Token': token },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
      cache: 'no-store',
    });
  } catch {
    throw new UIBridgeError('the dashboard did not answer', 0);
  }
  const answer = await response.json().catch(() => null) as (UIBranding & { error?: unknown }) | null;
  if (!response.ok || !answer) {
    const reason = typeof answer?.error === 'string' ? `: ${answer.error}` : '';
    throw new UIBridgeError(`the dashboard answered ${response.status}${reason}`, response.status);
  }
  return answer;
}

export const uiBrandingBridge: UIBrandingBridge = {
  get: () => bridgeCall('GET'),
  put: (body) => bridgeCall('PUT', body),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The longest server name the dashboard takes. A saved Title Studio design (every box set up since its first release)
 * carries the server name, and the UI refuses a design whose name is not 1 to 64 characters (`designSchema`,
 * packages/branding/lib/design.ts): a longer name would reach `youeye.yaml` and the apps but never the dashboard.
 */
export const SITE_NAME_MAX_LENGTH = 64;

/** Why `name` cannot be the server name, or null when it can. Counted as the design's schema counts: code points. */
export function siteNameProblem(name: string): string | null {
  const length = [...name].length;
  if (length < 1 || length > SITE_NAME_MAX_LENGTH) return `The server name must be 1 to ${SITE_NAME_MAX_LENGTH} characters`;
  return null;
}

/** What to write: the name, a title style (as the caller gives it), the icon settings. */
export interface UISiteNameWrite {
  siteName?: string;
  style?: Record<string, unknown>;
  iconConfig?: unknown;
}

/**
 * The bridge `PUT` body for `write` over the dashboard's `current` branding. A Title Studio design (the given style's
 * or, without one, the saved style's) takes the new name, since the UI keeps the design's name and the server name
 * equal and draws the title from it; the save names the revision it replaces.
 */
export function brandingUpdate(current: UIBranding, write: UISiteNameWrite): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (write.siteName !== undefined) body.site_name = write.siteName;
  const saved = isRecord(current.site_name_style) ? current.site_name_style : null;
  let style = write.style ?? (saved && isRecord(saved.mytitle) && write.siteName !== undefined ? saved : undefined);
  if (style) {
    if (isRecord(style.mytitle)) {
      if (write.siteName !== undefined) style = { ...style, mytitle: { ...style.mytitle, name: write.siteName } };
      const revision = saved?.mytitleRevision;
      body.expected_revision = typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) ? revision : null;
    }
    body.site_name_style = style;
  }
  if (write.iconConfig !== undefined) body.icon_config = write.iconConfig;
  return body;
}

export interface UISiteNameOptions {
  bridge?: UIBrandingBridge;
  /** How long to wait for a dashboard that is (re)starting, as after a YouEye ID change (ms). */
  waitMs?: number;
  /** Pause between tries while waiting (ms). */
  retryMs?: number;
}

/** The dashboard's branding, waiting up to `waitMs` while it cannot be reached or answers 5xx. */
export async function readUIBranding(options: UISiteNameOptions = {}): Promise<UIBranding> {
  const bridge = options.bridge ?? uiBrandingBridge;
  const deadline = Date.now() + (options.waitMs ?? 60_000);
  for (;;) {
    try {
      return await bridge.get();
    } catch (error) {
      const transient = !(error instanceof UIBridgeError) || error.status === 0 || error.status >= 500;
      if (!transient || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2_000));
    }
  }
}

/**
 * Write the server name (and the title style and icon settings when given) to the dashboard. Throws when the
 * dashboard cannot be reached, refuses the write, or answers with another name.
 */
export async function writeUISiteName(write: UISiteNameWrite, options: UISiteNameOptions = {}): Promise<void> {
  const bridge = options.bridge ?? uiBrandingBridge;
  const current = await readUIBranding(options);
  const saved = await bridge.put(brandingUpdate(current, write));
  if (write.siteName !== undefined && saved.site_name !== write.siteName) {
    throw new Error('the dashboard kept another name');
  }
}

/** `writeUISiteName`'s errors as one line for a step message. */
export function uiSiteNameFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
