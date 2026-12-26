/**
 * Why Drive or the Control Panel refused a change to Drive, as a code beside the English `error`: the pages show it in
 * the person's language (`driveRefusals` in the message files, one sentence per code). Drive's server sends
 * `password_limit`, `no_such_password`, `bad_name`, `setting_up` and `not_saved` (api/internal/drive/control.go).
 */
export const DRIVE_REFUSALS = [
  'password_limit', 'no_such_password', 'bad_name', 'setting_up', 'not_saved', 'not_running',
  'no_such_person', 'no_such_home', 'no_such_folder', 'no_such_app', 'no_such_disk',
  'home_in_use', 'still_in_use', 'storage_not_connected', 'storage_refused', 'limit_refused',
  'backup_over_limit', 'time_machine_on',
  // Deleting a shared folder (lib/market/shared-folders.ts).
  'folder_in_use', 'folder_kept', 'installing', 'backup_running', 'app_updating', 'apps_busy', 'several_storages',
] as const;
export type DriveRefusal = (typeof DRIVE_REFUSALS)[number];

/** A change the Control Panel refused: its status and, when the answer named one it knows, the reason's code. */
export class DriveChangeFailed extends Error {
  constructor(readonly status: number, readonly code: DriveRefusal | null) {
    super(code ?? String(status));
    this.name = 'DriveChangeFailed';
  }
}

/** The failure an answer of /settings/api/drive… stands for. */
export async function driveChangeFailed(response: Response): Promise<DriveChangeFailed> {
  const answer = await response.json().catch(() => null) as { code?: unknown } | null;
  return new DriveChangeFailed(response.status, DRIVE_REFUSALS.find(code => code === answer?.code) ?? null);
}

/** Why a change failed, in the page's language (`why`: the `driveRefusals` messages); '' when that isn't known. */
export function refusalReason(failure: unknown, why: (code: DriveRefusal) => string): string {
  return failure instanceof DriveChangeFailed && failure.code ? why(failure.code) : '';
}
