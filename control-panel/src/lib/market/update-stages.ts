/**
 * An app update's stages, in their order (pure: the updater says them, the update stream names them, the CLI prints
 * each once). Each is said once and the update never goes back to an earlier one.
 */
export const APP_UPDATE_STAGES = ['download', 'stopping', 'restore-point', 'new-image', 'starting', 'health-check', 'done', 'answering'] as const;
export type AppUpdateStage = typeof APP_UPDATE_STAGES[number];

/** The stages in plain English, for the stream and the CLI (the screens use their own catalogue, `appQueue.stage.*`). */
export const APP_UPDATE_STAGE_TEXT: Record<AppUpdateStage, string> = {
  download: 'Downloading the new version',
  stopping: 'Stopping the app',
  'restore-point': 'Making a restore point',
  'new-image': 'Putting the new version in place',
  starting: 'Starting the app',
  'health-check': 'Checking that the app works',
  done: 'Finishing',
  answering: 'Waiting for the app to be ready',
};

/** What a finished update says when it has nothing to add (the screens say it in their language). */
export const UPDATE_COMPLETE_TEXT = "Update complete; the app's data was kept.";
