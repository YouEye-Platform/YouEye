import { DriveError, ownerOf } from './api';
import { t } from './i18n';

const known = new Set([
  'not_found', 'exists', 'bad_name', 'top', 'full', 'forbidden', 'into_itself', 'csrf', 'sign_in', 'busy', 'network', 'identity_down', 'star_limit',
  // An app's own files (the apps folder).
  'read_only', 'cross_app', 'app_folder', 'app_refused_file', 'app_failed', 'app_no_key', 'app_add_key', 'app_refused',
  'app_busy', 'app_unreachable', 'app_gone', 'app_unsure', 'app_too_many', 'app_no_size', 'app_unread', 'in_use', 'no_home',
  'storage_missing',
  // The Library: a folder to look in, and one whose files go in the folders it holds.
  'view_only', 'pick_folder',
  // Sharing: with someone else's Home full or their share ended, and what can't be shared.
  'no_versions', 'no_version',
  'owner_full', 'not_shared', 'link', 'no_one', 'no_person', 'too_many_shares',
  // A file opened in an app.
  'type_not_opened', 'too_large', 'changed', 'open_in_office', 'not_text', 'not_editable', 'text_too_large',
]);
/** Those that name the person who shares, when it is known. */
const named = new Set(['owner_full', 'not_shared']);

/** An error code as words for people. `path` is what it was about: something shared says whose it is. */
export function codeText(code: string, path = ''): string {
  const owner = named.has(code) ? ownerOf(path) : '';
  if (owner) return t(`errorsBy.${code}`, { owner });
  return t(`errors.${known.has(code) ? code : 'other'}`);
}

/** An error as words for people. */
export function errorText(error: unknown): string {
  if (!(error instanceof DriveError)) return codeText('other');
  return codeText(error.code, typeof error.body.path === 'string' ? error.body.path : '');
}
