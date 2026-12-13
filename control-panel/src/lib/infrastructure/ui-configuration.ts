import { lstat, readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';

export type UIConfiguration = {
  identity_url: string; identity_internal_url: string;
  client_id: string; client_secret: string; jwt_secret: string;
  database_url: string; domain: string; base_url: string;
};

async function readSavedConfiguration(): Promise<string | undefined> {
  const path = '/var/lib/youeye/ui/.env';
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
      throw new Error('Persistent UI configuration is not protected');
    }
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * What reapplying the saved dashboard configuration did: `applied` (its sign-in and database binding went to Spine
 * again), `turned-off` (a set-up box whose dashboard was turned off: the saved file is whole but has no YouEye ID
 * client, and stays as it is), or `none` (a box before setup, nothing saved yet).
 */
export type SavedUIConfigurationResult = 'applied' | 'turned-off' | 'none';

const UI_CONFIGURATION_KEYS = ['IDENTITY_URL', 'IDENTITY_INTERNAL_URL', 'IDENTITY_CLIENT_ID',
  'IDENTITY_CLIENT_SECRET', 'JWT_SECRET', 'DATABASE_URL', 'UI_EXTERNAL_URL'];
/** Turning the dashboard off drops only these from its saved file (Spine's TurnOffUISignIn); the rest stays. */
const UI_SIGN_IN_KEYS = ['IDENTITY_CLIENT_ID', 'IDENTITY_CLIENT_SECRET'];

/**
 * The saved file's lines as Spine reads them (`corepart.ParseEnv`): Spine writes every value in single quotes
 * (`KEY='value'`, `Env.Render`) whenever it rewrites the file (turning the dashboard off does), and the Control Panel's
 * own setup wrote them bare; a value in matching single or double quotes loses them, `export ` and comments go.
 */
export function parseSavedEnv(text: string): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice('export '.length);
    const index = line.indexOf('=');
    if (index < 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (value.length >= 2 && ((value[0] === "'" && value.endsWith("'")) || (value[0] === '"' && value.endsWith('"')))) {
      value = value.slice(1, -1);
    }
    pairs.push([key, value]);
  }
  return pairs;
}

/** Restore the existing identity and database binding, without issuing secrets. */
export async function reapplySavedUIConfiguration(
  required: boolean,
  apply: (configuration: UIConfiguration) => Promise<unknown>,
  read: () => Promise<string | undefined> = readSavedConfiguration,
): Promise<SavedUIConfigurationResult> {
  const text = await read();
  if (text === undefined) {
    if (required) throw new Error('Persistent UI configuration is unavailable');
    return 'none'; // A fresh appliance is configured by the setup wizard.
  }
  const values = new Map<string, string>();
  let turnedOff = false;
  try {
    for (const [key, value] of parseSavedEnv(text)) {
      if (!UI_CONFIGURATION_KEYS.includes(key)) continue;
      if (values.has(key)) throw new Error();
      values.set(key, value);
    }
    const signIn = UI_SIGN_IN_KEYS.filter(key => values.get(key));
    if (!required && signIn.length === 0) return 'none';
    // Both sign-in keys gone and everything else whole is a dashboard turned off; one of them alone is a broken file.
    turnedOff = signIn.length === 0;
    const needed = turnedOff ? UI_CONFIGURATION_KEYS.filter(key => !UI_SIGN_IN_KEYS.includes(key)) : UI_CONFIGURATION_KEYS;
    if (needed.some(key => !values.get(key))) throw new Error();
    for (const key of ['IDENTITY_URL', 'IDENTITY_INTERNAL_URL', 'UI_EXTERNAL_URL']) {
      if (!['http:', 'https:'].includes(new URL(values.get(key)!).protocol)) throw new Error();
    }
    if (!['postgres:', 'postgresql:'].includes(new URL(values.get('DATABASE_URL')!).protocol)) throw new Error();
  } catch {
    throw new Error('Persistent UI configuration is invalid');
  }
  if (turnedOff) return 'turned-off';
  await apply({
    identity_url: values.get('IDENTITY_URL')!,
    identity_internal_url: values.get('IDENTITY_INTERNAL_URL')!,
    client_id: values.get('IDENTITY_CLIENT_ID')!,
    client_secret: values.get('IDENTITY_CLIENT_SECRET')!,
    jwt_secret: values.get('JWT_SECRET')!,
    database_url: values.get('DATABASE_URL')!,
    domain: new URL(values.get('UI_EXTERNAL_URL')!).host,
    base_url: values.get('UI_EXTERNAL_URL')!,
  });
  return 'applied';
}

/** Reconciliation can recreate the UI before Spine's update finalization runs. */
export async function reapplySavedUIBridgeToken(
  required: boolean,
  applyAndRead: (token: string) => Promise<string | undefined>,
  read: () => Promise<string | undefined> = async () => {
    try {
      const path = '/var/lib/youeye/control/.bridge_token';
      const stat = await lstat(path);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) {
        throw new Error('Persistent UI bridge authority is not protected');
      }
      return await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  },
): Promise<boolean> {
  const saved = await read();
  if (saved === undefined) {
    if (required) throw new Error('Persistent UI bridge authority is unavailable');
    return false;
  }
  const token = saved.trim();
  if (!token || /[\r\n\0]/.test(token)) throw new Error('Persistent UI bridge authority is invalid');
  try {
    const actual = await applyAndRead(token);
    const expectedBytes = Buffer.from(token);
    const actualBytes = Buffer.from(actual ?? '');
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      throw new Error();
    }
  } catch {
    throw new Error('UI bridge authority reconciliation failed');
  }
  return true;
}

export async function reconcileUIBridgeFile(
  token: string,
  read: () => Promise<{ token: string; mode: string } | undefined>,
  write: () => Promise<void>,
  restart: () => Promise<void>,
  prepareParent: () => Promise<void> = async () => {},
): Promise<string | undefined> {
  const matches = (value: Awaited<ReturnType<typeof read>>) => value?.token === token && value.mode === '600';
  if (matches(await read())) return token;
  await prepareParent();
  await write();
  const actual = await read();
  if (!matches(actual)) return undefined;
  // UI caches a missing token too. Clear that state after repairing the file.
  await restart();
  return actual!.token;
}

export type ExistingUIOperations = {
  setupCompleted(): Promise<boolean>;
  /** Spine's view: the dashboard's folder holds a YouEye ID client. */
  signInConfigured(): Promise<boolean>;
  /** `reapplySavedUIConfiguration(true, …)` against Spine. */
  reapply(): Promise<SavedUIConfigurationResult>;
  restoreBridge(required: boolean): Promise<void>;
  /** Health, and the container recreated when it is unhealthy. */
  verify(): Promise<'healthy' | 'repaired'>;
  /** Its resource policy and egress ACL. */
  secure(): Promise<void>;
};

/**
 * Repair of a youeye-ui that exists. A set-up box whose dashboard has no sign-in gets its saved configuration back,
 * unless the dashboard was turned off: then it stays off, and its service, health, resource policy and egress ACL are
 * still checked. A saved file that is broken fails the step. Answers the step's success line.
 */
export async function reconcileExistingUI(io: ExistingUIOperations): Promise<string> {
  const setupCompleted = await io.setupCompleted();
  let turnedOff = false;
  if (setupCompleted && !(await io.signInConfigured())) {
    turnedOff = (await io.reapply()) === 'turned-off';
  }
  await io.restoreBridge(setupCompleted);
  const result = await io.verify();
  await io.secure();
  if (turnedOff) {
    return result === 'repaired'
      ? 'YouEye UI turned off; its container repaired and HTTP health verified'
      : 'YouEye UI turned off; service and HTTP health verified';
  }
  return result === 'repaired'
    ? 'YouEye UI container repaired and HTTP health verified'
    : 'YouEye UI service and HTTP health verified';
}
