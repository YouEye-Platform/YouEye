/**
 * An app's "Update automatically" switch (install.json `autoUpdate`): `false` keeps the app out of the nightly
 * automatic app updates; absent, the app follows the box's switch (Settings → Updates). Changing it writes only the
 * record; nothing restarts.
 */

import type { InstallMetadata } from './types';

export class AutoUpdateSettingError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'AutoUpdateSettingError';
  }
}

export interface AppAutoUpdateStatus {
  appId: string;
  /** The app's own switch: false only when the owner turned it off. */
  autoUpdate: boolean;
}

export interface AutoUpdateSettingDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
}

async function serverDeps(): Promise<AutoUpdateSettingDeps> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  return { readMetadata: readInstallMetadata, saveMetadata: saveInstallMetadata };
}

/** Whether the record lets automatic updates take the app (the box's own switch is read by the job). */
export function appTakesAutomaticUpdates(meta: Pick<InstallMetadata, 'autoUpdate'> | null | undefined): boolean {
  return meta?.autoUpdate !== false;
}

export async function appAutoUpdateStatus(appId: string, deps?: AutoUpdateSettingDeps): Promise<AppAutoUpdateStatus> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new AutoUpdateSettingError(404, 'Installed app not found', 'not-found');
  return { appId, autoUpdate: appTakesAutomaticUpdates(meta) };
}

/** Turn the switch on (the record follows the box again) or off. The caller holds the app (`withAppLifecycle`). */
export async function changeAppAutoUpdate(appId: string, change: { autoUpdate?: unknown }, deps?: AutoUpdateSettingDeps): Promise<AppAutoUpdateStatus> {
  const call = deps ?? await serverDeps();
  if (typeof change.autoUpdate !== 'boolean') throw new AutoUpdateSettingError(400, 'Give autoUpdate: true or false');
  const meta = await call.readMetadata(appId);
  if (!meta) throw new AutoUpdateSettingError(404, 'Installed app not found', 'not-found');
  if (change.autoUpdate) delete meta.autoUpdate;
  else meta.autoUpdate = false;
  await call.saveMetadata(meta);
  return { appId, autoUpdate: appTakesAutomaticUpdates(meta) };
}
