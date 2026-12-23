import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { Star } from 'lucide-react';
import { api, type SearchResult } from './api';
import { t } from './i18n';
import { errorText } from './errors';

/** What the person starred, as last read: the marks in every list, the menus and the Starred page draw from it. */
interface Kept { answer?: SearchResult; error?: string; pending: ReadonlySet<string> }

let kept: Kept = { pending: new Set() };
let latest = 0;
const listeners = new Set<() => void>();

function keep(next: Partial<Kept>) {
  kept = { ...kept, ...next };
  for (const listener of listeners) listener();
}

/** Reads the stars again. Of several reads at once only the last one counts, so an older answer never undoes a change. */
export async function loadStars() {
  const mine = ++latest;
  try {
    const answer = await api.stars();
    if (mine === latest) keep({ answer, error: undefined });
  } catch (err) {
    if (mine === latest) keep({ error: errorText(err) });
  }
}

/** The page paths of what is starred: of an item seen in two places, both. */
export function starredPaths(answer?: SearchResult): ReadonlySet<string> {
  return new Set(answer?.entries.flatMap(file => [file.path, ...file.also ?? []]));
}

function pending(path: string, on: boolean) {
  const next = new Set(kept.pending);
  if (on) next.add(path); else next.delete(path);
  keep({ pending: next });
}

export interface Stars {
  answer?: SearchResult;
  error?: string;
  starred: (path: string) => boolean;
  /** Stars it, or takes its star away; shown once Drive has it. */
  toggle: (path: string) => Promise<void>;
  /** The star of a tile and of the viewer. `before` is called first when it is pressed. */
  button: (path: string, before?: () => void) => React.ReactNode;
}

export function useStars(tick: number, toast: (text: string) => void): Stars {
  const { answer, error, pending: waiting } = useSyncExternalStore(listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => kept, () => kept);
  useEffect(() => { void loadStars(); }, [tick]);
  const paths = useMemo(() => starredPaths(answer), [answer]);
  const starred = (path: string) => paths.has(path);
  const toggle = async (path: string) => {
    if (kept.pending.has(path)) return;
    // Not read yet: whether this stars it or takes its star away isn't known.
    if (!kept.answer) {
      toast(kept.error ?? t('loading'));
      return loadStars();
    }
    const on = !starredPaths(kept.answer).has(path);
    pending(path, true);
    try {
      await api.star(path, on);
      await loadStars();
    } catch (err) {
      toast(errorText(err));
    } finally {
      pending(path, false);
    }
  };
  const button = (path: string, before?: () => void) => {
    const on = starred(path);
    const label = t(on ? 'unstar' : 'star');
    // (Not `disabled` while Drive saves it: the keyboard would lose its place. A second press does nothing then.)
    return <button type="button" className="ib star" aria-disabled={!answer} aria-busy={waiting.has(path)} title={label} aria-label={label} aria-pressed={on}
      onClick={() => { before?.(); void toggle(path); }}><Star size={18} fill={on ? 'currentColor' : 'none'} /></button>;
  };
  return { answer, error, starred, toggle, button };
}

export function StarMark() {
  return <Star className="star-mark" fill="currentColor" size={14} aria-label={t('starred')} />;
}
