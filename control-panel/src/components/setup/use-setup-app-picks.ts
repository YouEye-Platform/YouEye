'use client';

/**
 * The apps picked on "Setting up your home" (docs/control-panel.md, "Apps picked during setup"). The page keeps the
 * picks itself: each change is saved with a debounced PUT, a save that fails (the Control Panel restarts during
 * setup) is sent again until it lands, and Continue saves what is left before it confirms. A save refused for good
 * (401: the setup session is gone) is not sent again, and a confirm that failed offers to go on anyway; the hand-off
 * passes on what is kept then (`lib/identity/setup-handoff.ts`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { listOf, needsConfirm, orderedPicks, type PickerList, type PicksAnswer } from '@/lib/setup/app-picks-view';

const SAVE_AFTER_MS = 600;
const RETRY_AFTER_MS = 3_000;
const LIST_TRIES = 20;

/**
 * A confirm that did not pass the picks on: the server said no (`refused`; its words are for the log), the setup
 * session is gone (`signedOut`), or it did not answer (`unanswered`: it restarts, YouEye ID is not ready yet).
 */
export class ConfirmPicksError extends Error {
  constructor(readonly kind: 'refused' | 'signedOut' | 'unanswered') { super(`The picks were not passed on (${kind}).`); }
}

export interface SetupAppPicksState {
  list: PickerList;
  picks: string[];
  /** The picks were passed on already (a second tab, or a reload after Continue): the boxes are read-only. */
  confirmed: boolean;
  /** Continue was pressed: some picks may be queued already, so the boxes stay read-only. */
  attempted: boolean;
  toggle(appId: string, picked: boolean): void;
  /** Saves what is left, then passes the picks on (`POST /api/setup/app-picks/confirm`). */
  confirm(): Promise<void>;
  /** Reads the list again when it could not be read (the Control Panel answers again after its restart). */
  retryList(): void;
  /** A backup is restored instead: nothing is ticked any more, and the list is read again when it is next shown. */
  forget(): void;
}

async function csrfToken(): Promise<string> {
  const response = await fetch('/api/auth/csrf', { cache: 'no-store' });
  if (!response.ok) throw new Error(`csrf ${response.status}`);
  return (await response.json()).csrfToken;
}

export function useSetupAppPicks(active: boolean): SetupAppPicksState {
  const [list, setList] = useState<PickerList>({ state: 'loading' });
  const [picks, setPicks] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const listRef = useRef<PickerList>(list);
  const picksRef = useRef<string[]>([]);
  // Changes not yet saved; a file kept on the server (even an emptied one); the person changed something here.
  const dirty = useRef(false);
  const stored = useRef(false);
  const touched = useRef(false);
  const csrf = useRef<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);
  /** A save answered 401: the setup session is gone, nothing more lands. */
  const signedOut = useRef(false);
  const loading = useRef(false);
  /** Counts the forgets: an answer asked for before one no longer counts. */
  const round = useRef(0);
  const unmounted = useRef(false);
  // The latest save and list read, for the timers that run them again.
  const saveAgain = useRef<() => Promise<boolean>>(async () => true);
  const loadAgain = useRef<(tries: number) => Promise<void>>(async () => {});

  useEffect(() => {
    // Mounted again (React's development check, a fast refresh): the timers and answers count again.
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (listTimer.current) clearTimeout(listTimer.current);
    };
  }, []);

  /** A write with the session's CSRF token; a refused token is fetched again once (it may predate a restart). */
  const send = useCallback(async (method: 'PUT' | 'POST', url: string, body?: unknown): Promise<Response> => {
    for (let attempt = 0; ; attempt += 1) {
      csrf.current ??= await csrfToken();
      const response = await fetch(url, {
        method, cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.current },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status !== 403 || attempt > 0) return response;
      csrf.current = null;
    }
  }, []);

  const save = useCallback(async (): Promise<boolean> => {
    if (saving.current) await saving.current;
    if (!dirty.current) return true;
    const sending = picksRef.current;
    const asked = round.current;
    const run = (async () => {
      try {
        const response = await send('PUT', '/api/setup/app-picks', { apps: sending });
        if (round.current !== asked) return true;
        if (response.status === 409) {
          // Passed on already, from another tab or the hand-off: nothing more to save here.
          dirty.current = false;
          stored.current = true;
          if (!unmounted.current) setConfirmed(true);
          return true;
        }
        if (response.status === 401) {
          // The setup session is gone: no try will land. Continue says so and offers to go on anyway.
          dirty.current = false;
          signedOut.current = true;
          return false;
        }
        if (!response.ok) throw new Error(`save ${response.status}`);
        stored.current = true;
        if (picksRef.current === sending) dirty.current = false;
        return true;
      } catch {
        return false;
      }
    })();
    saving.current = run;
    const saved = await run;
    saving.current = null;
    if (unmounted.current) return saved;
    // Still unsaved (it failed, or the person changed something meanwhile): again shortly.
    if (dirty.current && !saveTimer.current) {
      saveTimer.current = setTimeout(() => { saveTimer.current = null; void saveAgain.current(); }, saved ? SAVE_AFTER_MS : RETRY_AFTER_MS);
    }
    return saved;
  }, [send]);

  const loadList = useCallback(async (tries: number) => {
    if (loading.current || unmounted.current) return;
    loading.current = true;
    const asked = round.current;
    let answer: PicksAnswer | null = null;
    try {
      const response = await fetch('/api/setup/app-picks', { cache: 'no-store' });
      if (response.ok) answer = await response.json();
    } catch {
      // The Control Panel is restarting: tried again below.
    }
    if (round.current !== asked) return;
    loading.current = false;
    if (unmounted.current) return;
    if (!answer) {
      // Three misses show the line that the list can't be loaded; it keeps trying for about a minute.
      if (tries + 1 >= 3) setList((current) => current.state === 'ready' ? current : { state: 'unavailable' });
      if (tries + 1 < LIST_TRIES) listTimer.current = setTimeout(() => { listTimer.current = null; void loadAgain.current(tries + 1); }, RETRY_AFTER_MS);
      return;
    }
    const next = listOf(answer);
    listRef.current = next;
    setList(next);
    stored.current ||= answer.exists;
    setConfirmed(answer.confirmed);
    // The kept picks, unless the person already changed something on this page (theirs are newer).
    if (!touched.current) {
      picksRef.current = orderedPicks(next, answer.apps);
      setPicks(picksRef.current);
    }
  }, []);

  useEffect(() => { saveAgain.current = save; loadAgain.current = loadList; }, [save, loadList]);

  useEffect(() => {
    if (active && list.state === 'loading' && !loading.current && !listTimer.current) void loadList(0);
  }, [active, list.state, loadList]);

  const retryList = useCallback(() => {
    if (listRef.current.state === 'ready' || loading.current) return;
    if (listTimer.current) { clearTimeout(listTimer.current); listTimer.current = null; }
    void loadList(LIST_TRIES - 1);
  }, [loadList]);

  const toggle = useCallback((appId: string, picked: boolean) => {
    touched.current = true;
    const current = picksRef.current.filter((id) => id !== appId);
    picksRef.current = orderedPicks(listRef.current, picked ? [...current, appId] : current);
    setPicks(picksRef.current);
    dirty.current = true;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = null; void save(); }, SAVE_AFTER_MS);
  }, [save]);

  const forget = useCallback(() => {
    round.current += 1;
    for (const timer of [saveTimer, listTimer]) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
    loading.current = false;
    dirty.current = false;
    stored.current = false;
    touched.current = false;
    picksRef.current = [];
    listRef.current = { state: 'loading' };
    setPicks([]);
    setList(listRef.current);
    setConfirmed(false);
    setAttempted(false);
  }, []);

  const confirm = useCallback(async () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!(await save())) throw new ConfirmPicksError(signedOut.current ? 'signedOut' : 'unanswered');
    if (!needsConfirm({ stored: stored.current, picks: picksRef.current })) return;
    setAttempted(true);
    let response: Response;
    try {
      response = await send('POST', '/api/setup/app-picks/confirm');
    } catch {
      throw new ConfirmPicksError('unanswered');
    }
    // A 5xx is the server not answering yet (YouEye ID, the app queue); a 401 the session gone; anything else a
    // refusal. Their English words are for the log, never shown.
    if (!response.ok) {
      throw new ConfirmPicksError(response.status === 401 ? 'signedOut' : response.status >= 500 ? 'unanswered' : 'refused');
    }
    if (!unmounted.current) setConfirmed(true);
  }, [save, send]);

  return { list, picks, confirmed, attempted, toggle, confirm, retryList, forget };
}
