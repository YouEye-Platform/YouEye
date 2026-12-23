import { listRetainedApps } from '../market/metadata';
import { incompleteDataMessage, type MissingAppData } from '../market/missing-data';
import { listIssues, observeIssue, resolveIssue } from './issues';

const prefix = 'market.incomplete-data.';

export async function reportIncompleteData(appId: string, missing: MissingAppData) {
  await observeIssue({
    id: prefix + appId, severity: 'warning', source: 'market-updater',
    title: `Some kept data for ${appId} is missing`, body: incompleteDataMessage(appId, missing),
    fixable: false, debounce: 1,
  });
}

// The retained inventory also travels with a whole-box restore, independently of the update journal.
export async function syncIncompleteDataIssues() {
  const active = new Set<string>();
  for (const app of await listRetainedApps()) {
    if (!app.missingData || app.retainedRoots?.state !== 'incomplete') continue;
    active.add(prefix + app.appId);
    await reportIncompleteData(app.appId, app.missingData);
  }
  for (const issue of await listIssues()) {
    if (issue.id.startsWith(prefix) && !active.has(issue.id)) await resolveIssue(issue.id);
  }
}
