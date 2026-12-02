/**
 * Popularity on the box: what the catalog API passes on from an index entry's `popularity` (popularity.ts), the
 * Market's order, and the facts line of an app page. Pure functions, for the server and the browser alike.
 */

import type { MarketIndexEntry } from './market-format';

/** `MarketApp.popularity`: the market's score and trend (0–1) and the public numbers they came from. */
export interface MarketAppPopularity {
  score?: number;
  /** How fast the app gains stars among the market's apps (the score until that is known). */
  trend?: number;
  stars?: number;
  /** `github`, `codeberg` or `gitlab`. */
  forge?: string;
  /** Stars gained in the last 90 days. */
  starsGained90d?: number;
  pulls?: number;
  /** `dockerhub` (every pull ever) or `linuxserver` (pulls in the last month). */
  pullsSource?: string;
  /** YYYY-MM-DD. */
  lastRelease?: string;
  archived?: true;
}

/** The index entry's popularity for the catalog API; undefined when the market gave none. */
export function popularityOf(entry: Pick<MarketIndexEntry, 'popularity'>): MarketAppPopularity | undefined {
  const value = entry.popularity;
  if (!value) return undefined;
  const result: MarketAppPopularity = JSON.parse(JSON.stringify({
    score: value.score,
    trend: value.trend,
    stars: value.stars,
    forge: value.forge,
    starsGained90d: value.stars_90d,
    pulls: value.pulls,
    pullsSource: value.pulls_source,
    lastRelease: value.last_release,
    archived: value.archived,
  }));
  return Object.keys(result).length ? result : undefined;
}

type Ordered = { name: string; sourceId?: string; popularity?: { score?: number } };

/**
 * Which group an app is ordered in: 0 the official Market's apps with a score, 1 other markets' apps with a score,
 * 2 apps without one. A score is a rank among its own market's apps only, so the official Market's scores and another
 * market's are not one scale: a small market's first app is not the official Market's first. (`official` is the
 * official source's reserved id, source.ts.)
 */
const groupOf = (app: Ordered) => (app.popularity?.score === undefined ? 2 : app.sourceId === 'official' ? 0 : 1);

/**
 * The Market's order: the official Market's apps by score, highest first, then other markets' apps by their score,
 * then every app without one (native apps, apps added by URL, markets without popularity); equal scores by name.
 */
export function byPopularity(a: Ordered, b: Ordered): number {
  const group = groupOf(a) - groupOf(b);
  if (group) return group;
  const scoreA = a.popularity?.score ?? 0;
  const scoreB = b.popularity?.score ?? 0;
  return scoreB - scoreA || a.name.localeCompare(b.name);
}

const FORGE_NAMES: Record<string, string> = { github: 'GitHub', codeberg: 'Codeberg', gitlab: 'GitLab' };

export type PopularityFact =
  | { kind: 'stars'; count: number; forge?: string }
  | { kind: 'downloads'; count: number; monthly: boolean }
  /** For `Intl.RelativeTimeFormat`: zero or less, in days, months or years. */
  | { kind: 'lastRelease'; value: number; unit: 'day' | 'month' | 'year' }
  | { kind: 'archived' };

/**
 * The facts an app page states ("93K stars on GitHub · 810M downloads · last release 3 days ago"): the numbers as they
 * are, never the score. `now` in milliseconds.
 */
export function popularityFacts(popularity: MarketAppPopularity | undefined, now: number): PopularityFact[] {
  if (!popularity) return [];
  const facts: PopularityFact[] = [];
  if (popularity.stars !== undefined) {
    facts.push({ kind: 'stars', count: popularity.stars, forge: popularity.forge ? FORGE_NAMES[popularity.forge] : undefined });
  }
  if (popularity.pulls !== undefined) facts.push({ kind: 'downloads', count: popularity.pulls, monthly: popularity.pullsSource === 'linuxserver' });
  const released = popularity.lastRelease ? Date.parse(`${popularity.lastRelease}T00:00:00Z`) : NaN;
  if (Number.isFinite(released)) {
    const days = Math.max(0, Math.floor((now - released) / 86_400_000));
    if (days < 31) facts.push({ kind: 'lastRelease', value: days === 0 ? 0 : -days, unit: 'day' });
    else if (days < 365) facts.push({ kind: 'lastRelease', value: -Math.max(1, Math.round(days / 30.44)), unit: 'month' });
    else facts.push({ kind: 'lastRelease', value: -Math.max(1, Math.round(days / 365.25)), unit: 'year' });
  }
  if (popularity.archived) facts.push({ kind: 'archived' });
  return facts;
}

/**
 * The number a plural message picks its form by, for `count` shown as `shown`. A count shown in full picks by itself;
 * a compacted one ("93K", "1 тыс.", "1,2 Mio.") takes the form a noun has after a unit word, as for 5 in every
 * language the Control Panel ships (Russian "1 тыс. звёзд", never "1 тыс. звезда").
 */
export function pluralNumber(count: number, shown: string): number {
  return /^[\d\s.,'\u00a0\u202f]+$/.test(shown) ? count : 5;
}

/** A translator of the Market's `popularity.*` messages (`marketStore` in messages/*.json). */
export type PopularityTranslator = (key: string, values: Record<string, string | number>) => string;

/**
 * The facts line of an app page in `locale` ("93K stars on GitHub · 810M downloads · last release 3 days ago"), or
 * '' when the market gave no numbers. `now` in milliseconds.
 */
export function popularityLine(popularity: MarketAppPopularity | undefined, now: number, locale: string, t: PopularityTranslator): string {
  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const counted = (count: number) => {
    const shown = compact.format(count);
    return { n: pluralNumber(count, shown), count: shown };
  };
  return popularityFacts(popularity, now).map((fact) => {
    switch (fact.kind) {
      case 'stars': return fact.forge
        ? t('popularity.starsOn', { ...counted(fact.count), forge: fact.forge })
        : t('popularity.stars', counted(fact.count));
      case 'downloads': return t(fact.monthly ? 'popularity.downloadsMonthly' : 'popularity.downloads', counted(fact.count));
      // "today", "yesterday", "3 days ago"; months and years always with their number ("1 year ago", not "last year").
      case 'lastRelease': return t('popularity.lastRelease', {
        time: new Intl.RelativeTimeFormat(locale, { numeric: fact.unit === 'day' ? 'auto' : 'always' }).format(fact.value, fact.unit),
      });
      case 'archived': return t('popularity.archived', {});
    }
  }).join(' · ');
}
