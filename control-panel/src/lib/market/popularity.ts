/**
 * Popularity of a market's apps (docs/market-format.md, "Popularity").
 *
 * A catalog repository may hold `popularity.json`: public numbers per app (stars on its forge, the stars it had 90 days
 * ago, container pulls, the date of its last release, whether its repository is archived), collected by the
 * publisher. The generator (scripts/market-build.ts) reads it, works out one score and one trend per app with
 * `computePopularity`, and writes them with the facts into the app's index entry as `popularity`. Every box shows the
 * same numbers: a box never calls a forge or a registry itself.
 *
 * This module imports only zod: the generator runs it outside the Control Panel, and the box reads the index field
 * with `MarketPopularitySchema`.
 */

import { z } from 'zod/v4';

export const POPULARITY_FILE = 'popularity.json';

/** How much each number counts. The three add up to 1. */
export const POPULARITY_WEIGHTS = { stars: 0.5, growth: 0.35, pulls: 0.15 } as const;
/** An archived repository, or one without a release for `STALE_DAYS`, keeps this share of its score. */
export const STALE_FACTOR = 0.6;
export const STALE_DAYS = 365;

/** The container registries whose pull counts the file may carry. */
export const PULL_SOURCES = ['dockerhub', 'linuxserver'] as const;
export type PullSource = (typeof PULL_SOURCES)[number];

/** Forges whose stars the facts line names (by the repository's host). */
const FORGES: Record<string, string> = { 'github.com': 'github', 'codeberg.org': 'codeberg', 'gitlab.com': 'gitlab' };

const DATE = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/;
/** A date or an ISO time whose date exists (Date.parse reads "2026-02-30" as 2 March). */
const isTime = (value: string) => {
  const date = DATE.exec(value)?.[1];
  const day = date ? Date.parse(`${date}T00:00:00Z`) : NaN;
  return Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === date && Number.isFinite(Date.parse(value));
};
const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional();

// ─── popularity.json (read by the generator) ─────────────────

const PopularityRecordSchema = z.object({
  repo: z.string().max(500).refine((value) => {
    try { return new URL(value).protocol === 'https:'; } catch { return false; }
  }, 'must be an https URL').nullable().optional(),
  stars: Count,
  stars_90d_ago: Count,
  pulls: Count,
  pulls_source: z.enum(PULL_SOURCES).nullable().optional(),
  last_release: z.string().refine(isTime, 'must be a date (YYYY-MM-DD) or an ISO time').nullable().optional(),
  archived: z.boolean().nullable().optional(),
}).superRefine((value, ctx) => {
  if (value.pulls != null && value.pulls_source == null) ctx.addIssue({ code: 'custom', path: ['pulls_source'], message: 'pulls need pulls_source' });
});

/**
 * The file the publisher's collector writes. A field that is null or missing, and an app that is missing, is a
 * missing number; fields this generator does not know are ignored.
 */
export const PopularityFileSchema = z.object({
  fetched: z.string().refine(isTime, 'must be an ISO time'),
  apps: z.record(z.string(), PopularityRecordSchema),
});
export type PopularityFile = z.infer<typeof PopularityFileSchema>;

/** Parse `popularity.json`; throws with every problem (the generator refuses a malformed file). */
export function readPopularityFile(text: string): PopularityFile {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error(`${POPULARITY_FILE}: not JSON`); }
  const parsed = PopularityFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${POPULARITY_FILE}: ${parsed.error.issues.slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`);
  }
  return parsed.data;
}

// ─── The index field (read by every box from 0.6.21 on) ─────

const Share = z.number().min(0).max(1);

/**
 * An index entry's `popularity`. Every part is optional: an app has a score only when it has at least one number,
 * and the facts are the ones the file had. A reader that finds a value it cannot use drops the field, never the entry
 * (`MarketIndexEntrySchema`).
 */
export const MarketPopularitySchema = z.object({
  /** 0–1: how popular the app is among this market's apps. */
  score: Share.optional(),
  /** 0–1: how fast it gains stars among this market's apps (the score while no app has the stars of 90 days ago). */
  trend: Share.optional(),
  stars: z.number().int().nonnegative().optional(),
  /** `github`, `codeberg` or `gitlab`: where the stars are counted; missing for another host. */
  forge: z.string().max(40).optional(),
  /** Stars gained in the last 90 days (less than zero when the app lost stars). */
  stars_90d: z.number().int().optional(),
  pulls: z.number().int().nonnegative().optional(),
  /** `dockerhub`: every pull ever; `linuxserver`: pulls in the last month. */
  pulls_source: z.string().max(40).optional(),
  /** YYYY-MM-DD. */
  last_release: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Only ever `true`. */
  archived: z.literal(true).optional(),
});
export type MarketPopularity = z.infer<typeof MarketPopularitySchema>;

// ─── The score ──────────────────────────────────────────────

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * The percentile of each value among `values` (0–1, mid-rank: equal values share one, a lone value is 0.5). Ranks
 * do not change under a log scale, so the counts are ranked as they are: a 700-million-pull image is simply first.
 */
function percentiles(values: Map<string, number>): Map<string, number> {
  const sorted = [...values.values()].sort((a, b) => a - b);
  /** How many values are below `value` (or at most `value`, with `orEqual`). */
  const count = (value: number, orEqual: boolean) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (sorted[mid] < value || (orEqual && sorted[mid] === value)) low = mid + 1; else high = mid;
    }
    return low;
  };
  const result = new Map<string, number>();
  for (const [id, value] of values) {
    const below = count(value, false);
    result.set(id, (below + (count(value, true) - below) / 2) / sorted.length);
  }
  return result;
}

const forgeOf = (repo: string | null | undefined): string | undefined => {
  if (!repo) return undefined;
  try { return FORGES[new URL(repo).hostname.toLowerCase().replace(/^www\./, '')]; } catch { return undefined; }
};

/**
 * Score, trend and facts of every app of `ids` that the file names (ids it names that are not in the market are
 * ignored). The rules, in order:
 *
 * 1. Stars, the stars gained in 90 days and pulls are each ranked among the market's apps that have that number
 *    (pulls among apps whose pulls come from the same registry: all-time and monthly counts are not compared).
 * 2. The weighted average of the ranks an app has (`POPULARITY_WEIGHTS`).
 * 3. Missing numbers pull it toward the middle: confidence = the weight present; score = confidence × average +
 *    (1 − confidence) × 0.5.
 * 4. An archived repository, or no release for `STALE_DAYS` before the file's `fetched`, multiplies it by
 *    `STALE_FACTOR`.
 * 5. Trend = the rank of the stars gained in 90 days. While no app of the market has the stars of 90 days ago (the
 *    first 90 days of the collector's history), the score stands in for every app; after that an app without them
 *    has no trend (a score is no star growth, so the two are never ranked together).
 *
 * An app with none of the three numbers gets no score (and no trend), only its facts. Values are rounded to three
 * decimals, so the same file always builds the same bytes.
 */
export function computePopularity(file: PopularityFile, ids: Iterable<string>): Map<string, MarketPopularity> {
  const fetched = Date.parse(file.fetched);
  const stars = new Map<string, number>();
  const growth = new Map<string, number>();
  const pulls = new Map<PullSource, Map<string, number>>();
  const listed: string[] = [];
  for (const id of ids) {
    if (!Object.hasOwn(file.apps, id)) continue;
    listed.push(id);
    const record = file.apps[id];
    if (record.stars != null) {
      stars.set(id, record.stars);
      if (record.stars_90d_ago != null) growth.set(id, record.stars - record.stars_90d_ago);
    }
    if (record.pulls != null && record.pulls_source != null) {
      if (!pulls.has(record.pulls_source)) pulls.set(record.pulls_source, new Map());
      pulls.get(record.pulls_source)!.set(id, record.pulls);
    }
  }
  const starRank = percentiles(stars);
  const growthRank = percentiles(growth);
  const pullRank = new Map<string, number>();
  for (const group of pulls.values()) for (const [id, rank] of percentiles(group)) pullRank.set(id, rank);

  const result = new Map<string, MarketPopularity>();
  for (const id of listed.sort()) {
    const record = file.apps[id];
    const parts: Array<[number, number]> = [];
    if (starRank.has(id)) parts.push([POPULARITY_WEIGHTS.stars, starRank.get(id)!]);
    if (growthRank.has(id)) parts.push([POPULARITY_WEIGHTS.growth, growthRank.get(id)!]);
    if (pullRank.has(id)) parts.push([POPULARITY_WEIGHTS.pulls, pullRank.get(id)!]);
    const lastRelease = record.last_release ? DATE.exec(record.last_release)![1] : undefined;
    const stale = record.archived === true
      || (lastRelease !== undefined && Date.parse(`${lastRelease}T00:00:00Z`) < fetched - STALE_DAYS * 86_400_000);
    let score: number | undefined;
    let trend: number | undefined;
    if (parts.length) {
      const confidence = parts.reduce((total, [weight]) => total + weight, 0);
      const average = parts.reduce((total, [weight, rank]) => total + weight * rank, 0) / confidence;
      score = round((confidence * average + (1 - confidence) * 0.5) * (stale ? STALE_FACTOR : 1));
      trend = growthRank.has(id) ? round(growthRank.get(id)!) : growthRank.size === 0 ? score : undefined;
    }
    const popularity: MarketPopularity = JSON.parse(JSON.stringify({
      score,
      trend,
      stars: record.stars ?? undefined,
      forge: record.stars != null ? forgeOf(record.repo) : undefined,
      stars_90d: growth.get(id),
      pulls: pullRank.has(id) ? record.pulls! : undefined,
      pulls_source: pullRank.has(id) ? record.pulls_source! : undefined,
      last_release: lastRelease,
      archived: record.archived === true ? true : undefined,
    }));
    if (Object.keys(popularity).length) result.set(id, popularity);
  }
  return result;
}
