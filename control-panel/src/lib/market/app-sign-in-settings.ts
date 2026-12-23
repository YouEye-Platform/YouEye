/**
 * Settings → Apps → the app → Default sign-in → Change, and `youeye app sign-in`: a new user name and/or password for
 * a credentials entry with `choose: { change: restart }`. Like a change of the owner's values (`app-inputs-settings.ts`):
 * the new values are written (the password to its secret file, the user name to the sign-in store), every env value,
 * `command` and file that uses them is rendered again, and the app is restarted unless it was stopped. When anything
 * fails after the first write, the old values are written back, rendered and the app restarted again.
 *
 * An entry whose password is the app's API key (`api_key:`), or that one of the app's own connect files uses, also
 * re-wires its connections afterwards, so connected apps sign in with the new password, and YouEye AI takes it when
 * the app serves AI models.
 *
 * Values never reach install.json, events, logs or an answer.
 */

import { SignInValueError, checkSignInValue, passwordReachesConnections, usesCredential, usesSecret } from './app-format/sign-in';
import { readStoredInputs } from './app-inputs';
import {
  applyRenders, InputSettingsError, runningAppContainers, serverDeps as inputServerDeps, templateRenders, withInputs,
  type InputRender, type InputSettingsDeps,
} from './app-inputs-settings';
import { appSignInStore, choosableEntry, pendingSignInUndo, PENDING_SIGN_IN, restoreSignInValues,
  type AppSignInStore, type SignInUndo } from './app-sign-in';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

export interface SignInChange {
  /** The credentials entry's id. */
  id: string;
  username?: string;
  password?: string;
}

export interface SignInSettingsDeps extends InputSettingsDeps {
  signIn: AppSignInStore;
  readSecret(appId: string, name: string): Promise<string | null>;
  writeSecret(appId: string, name: string, value: string): Promise<void>;
  runningContainers(meta: InstallMetadata): Promise<string[]>;
  /** The app's API key changed: its connections are wired again and YouEye AI is told. */
  keyChanged(appId: string): Promise<void>;
}

export interface SignInChangeResult {
  appId: string;
  id: string;
  /** The user name the entry has now. */
  username: string;
  restarted: boolean;
  /** Connected apps are wired again with the new key. */
  rewired: boolean;
}

function signInRenderContext(base: Partial<VariableContext>, id: string, name: string, secretName: string,
  secret: string | null): Partial<VariableContext> {
  return { ...base, secret: { ...base.secret, ...(secret !== null ? { [secretName]: secret } : {}) },
    credential: { ...base.credential, [id]: { username: name } } };
}

async function restoreSignIn(meta: InstallMetadata, manifest: AppManifest, deps: SignInSettingsDeps, undo: SignInUndo): Promise<void> {
  const appId = meta.appId;
  try {
    const entry = choosableEntry(manifest, undo.id);
    const name = undo.username;
    const secret = undo.password;
    if (secret && secret.name !== entry.passwordSecret) throw new Error('Password secret changed');
    const restored = await restoreSignInValues(appId, undo, deps.signIn, deps.writeSecret);
    const base = withInputs(manifest, await deps.context(meta, manifest), await readStoredInputs(appId, manifest, deps.store));
    const context = signInRenderContext(base, entry.id, name === undefined ? base.credential?.[entry.id]?.username ?? entry.username
      : name ?? entry.username, entry.passwordSecret, secret?.value ?? null);
    const uses = (text: string | undefined) => (name !== undefined && usesCredential(text, [entry.id]))
      || (secret !== undefined && usesSecret(text, [secret.name]));
    // Older dev builds did not record the running set. Recover the app's desired running state for those records.
    const running = undo.running ?? meta.containers.map(container => container.containerName);
    await applyRenders(meta, templateRenders(manifest, meta, context, uses), context, deps, running);
    if (!restored) throw new Error('The private stores could not be restored');
    await deps.signIn.remove(appId, PENDING_SIGN_IN);
  } catch {
    throw new InputSettingsError(500, 'YouEye could not restore all of the previous sign-in settings. '
      + 'Retry the sign-in change to finish restoring them.', 'sign-in-rollback-pending');
  }
}

async function rewireSignIn(appId: string, deps: SignInSettingsDeps): Promise<void> {
  try {
    await deps.keyChanged(appId);
  } catch {
    throw new InputSettingsError(500, 'The new sign-in was saved, but some connections could not be queued to use it. '
      + 'Submit the same password again to retry.', 'sign-in-rewire-pending');
  }
}

/**
 * The owner's change of one entry. The caller holds the app (`withAppLifecycle`, then `withAppNetworkOperationLock`).
 * Refusals: 400 `sign-in-invalid` (no such entry, nothing given, a bad value), 409 `sign-in-fixed` (chosen at install
 * only), 409 `sign-in-not-set-up` (the account was never made on this box).
 */
export async function changeAppSignIn(appId: string, change: SignInChange, deps?: SignInSettingsDeps): Promise<SignInChangeResult> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new InputSettingsError(404, 'Installed app not found');
  if (meta.lifecycleState === 'installing') throw new InputSettingsError(409, 'The app is still being installed');
  const manifest = await call.readManifest(appId);
  const pending = await pendingSignInUndo(appId, meta.installationId, call.signIn).catch(() => {
    throw new InputSettingsError(500, 'YouEye could not read the recovery record for this sign-in.', 'sign-in-rollback-pending');
  });
  if (pending) await restoreSignIn(meta, manifest, call, pending);

  let entry: ReturnType<typeof choosableEntry>;
  let username: string | undefined;
  let password: string | undefined;
  try {
    entry = choosableEntry(manifest, change.id);
    if (change.username === undefined && change.password === undefined) {
      throw new SignInValueError(change.id, null, 'give a new user name, a new password or both');
    }
    if (entry.choose!.change !== 'restart') {
      throw new InputSettingsError(409, `This sign-in was chosen at install. To change it, use ${manifest.metadata.name}'s own settings.`,
        'sign-in-fixed');
    }
    if (change.username !== undefined) username = checkSignInValue(entry.choose, 'username', change.username, change.id);
    if (change.password !== undefined) password = checkSignInValue(entry.choose, 'password', change.password, change.id);
  } catch (error) {
    if (error instanceof SignInValueError) throw new InputSettingsError(400, error.message, error.code);
    throw error;
  }
  if ((meta.lateSecrets ?? []).includes(entry.passwordSecret)) {
    throw new InputSettingsError(409, 'This sign-in was never set up on this box, so it cannot be changed', 'sign-in-not-set-up');
  }

  const secretName = entry.passwordSecret;
  const oldUsername = await call.signIn.read(appId, entry.id);
  const oldPassword = await call.readSecret(appId, secretName);
  if (password !== undefined && !oldPassword) {
    throw new InputSettingsError(409, 'This sign-in was never set up on this box, so it cannot be changed', 'sign-in-not-set-up');
  }
  const userChanged = username !== undefined && username !== (oldUsername ?? entry.username);
  const passwordChanged = password !== undefined && password !== oldPassword;
  const isKey = password !== undefined && passwordReachesConnections(manifest, secretName);
  if (!userChanged && !passwordChanged) {
    if (isKey) await rewireSignIn(appId, call);
    return { appId, id: entry.id, username: oldUsername ?? entry.username, restarted: false, rewired: isKey };
  }

  // Everything is resolved before the first write: a template that cannot be rendered changes nothing.
  const base = withInputs(manifest, await call.context(meta, manifest), await readStoredInputs(appId, manifest, call.store));
  const uses = (text: string | undefined) => (passwordChanged && usesSecret(text, [secretName]))
    || (userChanged && usesCredential(text, [entry.id]));
  const nextCtx = signInRenderContext(base, entry.id, userChanged ? username! : oldUsername ?? entry.username, secretName,
    passwordChanged ? password! : oldPassword);
  let renders: InputRender[];
  try {
    renders = templateRenders(manifest, meta, nextCtx, uses);
  } catch {
    throw new InputSettingsError(409, 'A file or setting that uses this sign-in also needs a credential this box cannot read back, '
      + 'so nothing was changed.', 'sign-in-render-failed');
  }

  const running = renders.length && meta.enabled !== false && meta.desiredState !== 'stopped' ? await call.runningContainers(meta) : [];
  const undo: SignInUndo = { id: entry.id, installationId: meta.installationId, running,
    ...(userChanged ? { username: oldUsername } : {}),
    ...(passwordChanged && oldPassword !== null ? { password: { name: secretName, value: oldPassword } } : {}) };
  await call.signIn.write(appId, PENDING_SIGN_IN, JSON.stringify(undo));
  let restarted: boolean;
  try {
    if (userChanged) await call.signIn.write(appId, entry.id, username!);
    if (passwordChanged) await call.writeSecret(appId, secretName, password!);
    restarted = await applyRenders(meta, renders, nextCtx, call, running);
    await call.signIn.remove(appId, PENDING_SIGN_IN);
  } catch {
    await restoreSignIn(meta, manifest, call, undo);
    throw new InputSettingsError(500, 'The new sign-in could not be applied. YouEye restored the previous sign-in.', 'sign-in-apply-failed');
  }

  // The app's API key, or a password its own connect files hand to another app: its connections are set up again.
  if (isKey) await rewireSignIn(appId, call);
  console.log(`[app-sign-in] ${appId}: sign-in ${entry.id} changed (${[userChanged && 'user name', passwordChanged && 'password']
    .filter(Boolean).join(' and ')})${restarted ? ', restarted' : ''}`);
  return { appId, id: entry.id, username: userChanged ? username! : oldUsername ?? entry.username, restarted, rewired: isKey };
}

export async function serverDeps(): Promise<SignInSettingsDeps> {
  const { readAppSecret, writeAppSecret } = await import('@/lib/infrastructure/secrets');
  return {
    ...await inputServerDeps(),
    signIn: appSignInStore,
    readSecret: readAppSecret,
    writeSecret: writeAppSecret,
    runningContainers: runningAppContainers,
    keyChanged: async (appId) => {
      const { markConnectionsForKeyChange } = await import('@/lib/bridges/manager');
      await markConnectionsForKeyChange(appId);
      void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);
    },
  };
}
