import { DRIVE_CONTAINER } from './constants';
import { isFolderDevice, readDriveInstance, setDriveDevices } from './container';
import { readPrivateFile, reloadDrive } from './client';
import { driveReloadDone, requestDriveReconcile, withDriveIdle, writeDriveConfig } from './keeper';
import type { DriveConfig } from './config';
import { join } from 'path';
import { DRIVE_CONFIG_FILE, DRIVE_STATE_DIR } from './constants';

/**
 * Runs `work` (a shared folder's delete) with Drive no longer using the folder: people's connections to it end and
 * youeye-drive lets go of its mount first, under Drive's lock so no pass mounts it again meanwhile. After a failed
 * delete the next pass mounts it again. While the keeper makes or replaces the container it throws DriveBusyError at
 * once (its caller holds the platform's admission, which must not wait minutes).
 */
export async function withoutDriveSharedFolder<T>(group: string, work: () => Promise<T>): Promise<T> {
  const device = `shared-${group}`;
  try {
    return await withDriveIdle(async () => {
      const instance = await readDriveInstance();
      if (instance?.devices?.[device]) {
        const config = await readPrivateFile(join(DRIVE_STATE_DIR, DRIVE_CONFIG_FILE))
          .then(text => JSON.parse(text) as DriveConfig, () => null);
        if (config?.shared?.some(folder => folder.group === group)) {
          const without: DriveConfig = { ...config, shared: config.shared.filter(folder => folder.group !== group),
            ...(config.apps ? { apps: config.apps.map(app => ({ ...app, folders: app.folders.filter(f => f !== group) }))
              .filter(app => app.folders.length || app.files) } : {}) };
          if (without.apps && without.apps.length === 0) delete without.apps;
          // Its household folders go with it.
          const household = config.household?.filter(folder => folder.space !== group);
          if (household?.length) without.household = household; else delete without.household;
          // (A reload that fails stays owed: the pass asked for below asks Drive again.)
          if (await writeDriveConfig(without) && instance.status === 'Running') await reloadDrive().then(() => driveReloadDone()).catch(() => undefined);
        }
        const base: Record<string, Record<string, string>> = {};
        const folders: Record<string, Record<string, string>> = {};
        for (const [name, value] of Object.entries(instance.devices)) {
          if (name === device) continue;
          if (isFolderDevice(name)) folders[name] = value;
          else base[name] = value;
        }
        await setDriveDevices(base, folders);
        console.log(`[drive] ${DRIVE_CONTAINER} let go of the shared folder ${group}`);
      }
      return work();
    });
  } finally {
    requestDriveReconcile();
  }
}
