'use client';

import { createContext, useContext } from 'react';

/**
 * Whether the person signed in to the Market has a dashboard of their own (a YouEye account). A sign-in with the
 * box's system account or the command line has none: nothing personal (such as pinning an app to the drawer) is
 * offered then. Off until the Market's layout says otherwise.
 */
const MarketPersonContext = createContext(false);

export function MarketPersonProvider({ hasUserContext, children }: { hasUserContext: boolean; children: React.ReactNode }) {
  return <MarketPersonContext.Provider value={hasUserContext}>{children}</MarketPersonContext.Provider>;
}

export function useHasDashboardUser(): boolean {
  return useContext(MarketPersonContext);
}
