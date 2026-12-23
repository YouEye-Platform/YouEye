import { useCallback, useEffect, useState } from 'react';

/**
 * A picture Drive makes may be refused because it is busy with others, which an <img> can't tell from a file without
 * one: asked once more after two seconds before it counts as failed. Not shown while `waiting`.
 */
export function useSecondTry(fail: () => void) {
  const [state, setState] = useState<'first' | 'waiting' | 'second'>('first');
  useEffect(() => {
    if (state !== 'waiting') return;
    const timer = setTimeout(() => setState('second'), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const onError = useCallback(() => { if (state === 'first') setState('waiting'); else fail(); }, [state, fail]);
  return { waiting: state === 'waiting', onError };
}
