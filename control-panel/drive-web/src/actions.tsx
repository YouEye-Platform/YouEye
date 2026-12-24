import { useState, type ReactNode } from 'react';
import { api, DriveError, firstError, idsOf, type Entry, type MeApp, type MyShare } from './api';
import { t } from './i18n';
import { errorText } from './errors';
import { NameDialog, OlderVersionsDialog, PickFolderDialog, restoredText } from './dialogs';
import { showsDotNames } from './appfiles';
import { keepsVersions, placeName } from './places';
import { loadShares } from './shares';
import { ShareDialog } from './sharing';
import { baseName, type ViewProps } from './views';

/** A file or folder where it lies. */
export interface Item { path: string; entry: Entry }
export type Ask = 'rename' | 'move' | 'copy' | 'share' | 'older';

/**
 * What a menu does to an item, wherever it is listed (a folder, search results, Recent, Starred), with the dialogs it
 * asks in. `reload` reads the list it is in again; `onChanged` hears that the places themselves may have changed.
 */
export function useItemActions({ me, go, toast, reload, onChanged }: Pick<ViewProps, 'me' | 'go' | 'toast' | 'onChanged'> & { reload: () => Promise<void> }) {
  /** `start` is the folder the picker opens at; null: the places (the person may not change where the item lies). */
  const [asked, setAsked] = useState<(Item & { kind: Ask; start: string | null; again?: MyShare }) | null>(null);
  const home = me.places.find(place => place.kind === 'home' && place.mounted);
  const rootOf = (path: string) => path.split('/')[1];
  const placeOf = (path: string) => me.places.find(place => place.root === rootOf(path));
  // Home's own things may be shared: their shares follow a move.
  const changed = async (path: string) => {
    await reload();
    if (placeOf(path)?.kind === 'home') void loadShares().catch(() => {});
  };

  const ask = (kind: Ask, { path, entry }: Item, start: string | null) => {
    // A folder's older versions are a page of their own.
    if (kind === 'older' && entry.dir) go({ view: 'older', path });
    else setAsked({ kind, path, entry, start });
  };
  /** Shares what has the name of something the person shared, with the same people. */
  const shareAgain = ({ path, entry }: Item, again: MyShare) => setAsked({ kind: 'share', path, entry, start: null, again });
  const remove = async ({ path, entry }: Item) => {
    try {
      const failed = firstError((await api.remove([path], idsOf(path, entry))).results);
      if (failed) throw failed;
      await reload();
      toast(t(keepsVersions(me, path) ? 'movedToTrashOlder' : 'movedToTrash', { name: entry.name, days: me.trash_days }), {
        label: t('undo'),
        run: async () => {
          try {
            const { items } = await api.trash();
            // (What the person deleted from another's folder is not theirs to delete for good, but theirs to put back.)
            const mine = items.filter(item => !item.by && !item.replaced && item.path === path).sort((a, b) => b.deleted.localeCompare(a.deleted))[0];
            if (!mine) throw new DriveError('not_found', 404);
            const again = firstError((await api.restore([mine.id])).results);
            if (again) throw again;
            await reload();
            toast(t('restored', { name: entry.name }));
          } catch (err) {
            toast(errorText(err));
          }
        },
      });
    } catch (err) {
      toast(errorText(err));
    }
  };
  const saveToHome = async ({ path, entry }: Item) => {
    try {
      const answer = await api.copy([path], `/${home!.root}`, idsOf(path, entry));
      const failed = firstError(answer.results);
      if (failed) throw failed;
      toast(t('savedToHome', { name: baseName(answer.results[0]?.to ?? entry.name) }));
    } catch (err) {
      toast(errorText(err));
    }
  };
  // Send to an app: into a WebDAV app's folder at once; into a tree, the folder that takes new files is picked.
  const sendTo = async (item: Item, target: MeApp) => {
    const dir = `/${me.apps_root}/${target.files!.folder}`;
    if (target.files!.kind !== 'webdav') return ask('copy', item, dir);
    try {
      const failed = firstError((await api.copy([item.path], dir, idsOf(item.path, item.entry))).results);
      if (failed) throw failed;
      toast(t('sentTo', { name: item.entry.name, app: target.name }));
    } catch (err) {
      toast(errorText(err));
    }
  };

  const close = () => setAsked(null);
  let dialog: ReactNode = null;
  if (asked) {
    const { kind, path, entry, start, again } = asked;
    if (kind === 'share') dialog = <ShareDialog ask={{ path, name: entry.name, again }} onDone={toast} onClose={close} />;
    else if (kind === 'older') {
      dialog = <OlderVersionsDialog path={path} change={start !== null} onClose={close}
        onRestored={async back => { await reload(); toast(restoredText(entry.name, back)); onChanged?.(); }} />;
    } else if (kind === 'rename') {
      dialog = <NameDialog title={t('rename')} label={t('newName')} initial={entry.name} dots={showsDotNames(me, path)} action={t('save')} onClose={close}
        onSave={async name => { await api.rename(path, name, entry.id); await changed(path); }} />;
    } else {
      const move = kind === 'move';
      dialog = <PickFolderDialog me={me} start={start} apps={!move || rootOf(path) === me.apps_root} onClose={close}
        title={t(move ? 'moveTitle' : 'copyTitle', { name: entry.name })} action={t(move ? 'moveHere' : 'copyHere')}
        onPick={async dir => {
          const answer = move ? await api.move([path], dir, idsOf(path, entry)) : await api.copy([path], dir, idsOf(path, entry));
          const failed = firstError(answer.results, dir);
          if (failed) throw failed;
          await changed(path);
          const target = placeOf(dir);
          const label = dir.split('/').length > 2 ? baseName(dir) : placeName(target?.kind, target?.name ?? '');
          toast(t(move ? 'movedTo' : 'copiedTo', { folder: label }));
        }} />;
    }
  }
  /** Undefined while the person has no Home. */
  return { ask, shareAgain, remove, saveToHome: home && saveToHome, sendTo, dialog };
}
