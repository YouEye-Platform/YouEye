/**
 * The suggested connections, shared by the Apps list (each row's "N connections to approve") and an app page's
 * Connections section. One suggestion concerns both of its apps, so a change made on one app's page also
 * changes the other app's count: after each approve, dismiss or disconnect, the section reads the list again here,
 * once, and every view that shows it follows. Without React, so a test can drive it.
 */
import type { ConnectionSuggestion } from "./app-connections-model";

type Listener = (suggestions: ConnectionSuggestion[]) => void;

export interface SuggestionsStore {
  /** The last list read (empty before the first). */
  current(): ConnectionSuggestion[];
  /**
   * Read the list again. A call made while a read runs gets one more read after it (the change it follows may have
   * landed after that read started); calls made meanwhile share that next read. `null` when it could not be read (the
   * last list stays).
   */
  refresh(): Promise<ConnectionSuggestion[] | null>;
  /** Called with each new list; returns the unsubscribe. */
  subscribe(listener: Listener): () => void;
}

export function createSuggestionsStore(read: () => Promise<Response>): SuggestionsStore {
  let list: ConnectionSuggestion[] = [];
  let running: Promise<ConnectionSuggestion[] | null> | null = null;
  let next: Promise<ConnectionSuggestion[] | null> | null = null;
  const listeners = new Set<Listener>();
  const start = () => {
    running = (async () => {
      try {
        const res = await read();
        if (!res.ok) return null;
        const all = await res.json();
        list = Array.isArray(all) ? all : [];
        for (const listener of listeners) listener(list);
        return list;
      } catch {
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  return {
    current: () => list,
    refresh() {
      if (!running) return start();
      next ??= running.then(() => {
        next = null;
        return running ?? start();
      });
      return next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/** The page's one store (`GET /api/suggestions`; administrators only). */
export const connectionSuggestions = createSuggestionsStore(() => fetch("/api/suggestions", { cache: "no-store" }));
