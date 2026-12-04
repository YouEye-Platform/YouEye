/**
 * The Market home's order: the Trending row, and each category's own trending apps (big cards) before the rest of its
 * apps (icons). Both read the market's popularity (`MarketApp.popularity`, popularity-view.ts): its trend, else its
 * score. A market that gives neither leaves Trending empty and every category as icons in the Market's order
 * (`byPopularity`: by name without scores). Pure functions, for the browser and tests.
 */

import { byPopularity, type MarketAppPopularity } from './popularity-view';

interface Orderable {
  name: string;
  sourceId?: string;
  integration?: string;
  popularity?: Pick<MarketAppPopularity, 'score' | 'trend'>;
}

/** How many apps the Trending row shows. */
export const TRENDING_SIZE = 8;

/** The most big cards a category leads with. */
export const CATEGORY_LEAD_MAX = 3;

/** The trend counts as "rising fast" from this percentile of star growth among the market's apps. */
export const RISING_FAST = 0.8;

/** How hot an app is: its trend, else its score (the market gives the score until it knows the trend). */
const heat = (app: Orderable) => app.popularity?.trend ?? app.popularity?.score;

/**
 * The apps by heat, hottest first: native apps left out (they have their own section and no public numbers), and
 * apps without numbers. A trend is a rank among its own market's apps, so the official Market's apps come before
 * other markets' (as in `byPopularity`); equal heat by name.
 */
function hottest<T extends Orderable>(apps: T[]): T[] {
  const official = (app: T) => Number(app.sourceId !== 'official');
  return apps
    .filter((app) => app.integration !== 'native' && heat(app) !== undefined)
    .sort((a, b) => official(a) - official(b) || (heat(b) as number) - (heat(a) as number) || a.name.localeCompare(b.name));
}

/** The Trending row: the market's hottest apps. Empty when no app has a trend or a score. */
export function trendingApps<T extends Orderable>(apps: T[], size = TRENDING_SIZE): T[] {
  return hottest(apps).slice(0, size);
}

/**
 * A category on the home: its trending apps as big cards (about a third of its apps, one to three), then the rest of
 * its apps as icons in the Market's order. A category with no numbers has no big cards.
 */
export function categoryParts<T extends Orderable>(apps: T[]): { lead: T[]; rest: T[] } {
  const size = Math.min(CATEGORY_LEAD_MAX, Math.ceil(apps.length / 3));
  const lead = hottest(apps).slice(0, size);
  const rest = apps.filter((app) => !lead.includes(app)).sort(byPopularity);
  return { lead, rest };
}

/** The one fact a Trending card states: its stars (else its downloads), and whether it is rising fast. */
export interface TrendFact {
  stars?: number;
  downloads?: number;
  /** The downloads are a month's (`pullsSource` linuxserver), not every download ever. */
  monthly?: boolean;
  risingFast: boolean;
}

export function trendFact(popularity: MarketAppPopularity | undefined): TrendFact | null {
  if (!popularity) return null;
  // "Rising fast" only from real star growth, never from the score that stands in for it.
  const risingFast = popularity.starsGained90d !== undefined && (popularity.trend ?? 0) >= RISING_FAST;
  if (popularity.stars !== undefined) return { stars: popularity.stars, risingFast };
  if (popularity.pulls !== undefined) return { downloads: popularity.pulls, monthly: popularity.pullsSource === 'linuxserver', risingFast };
  return risingFast ? { risingFast } : null;
}

/** How many lines a row of icons stacks: one for a few apps, two for a handful, three for many. */
export function rowLines(count: number): 1 | 2 | 3 {
  if (count >= 9) return 3;
  if (count >= 4) return 2;
  return 1;
}
