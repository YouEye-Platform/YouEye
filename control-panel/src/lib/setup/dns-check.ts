/**
 * Whether the box's name resolves on its home network (Spine's `GET /api/appliance/dns-check`).
 *
 * Some routers drop DNS answers that point at private addresses (DNS rebinding protection). A YouEye Name, or an own
 * domain whose record holds the box's LAN address, then works on the box and on the internet but not on the
 * household's devices. Spine asks the DNS servers the host got from its network (the household's) and a public
 * resolver, and compares. The last result is kept in memory only: the Names heartbeat refreshes it, Settings →
 * Network and the setup pages read it or ask again.
 */
import { spineClient, type SpineDnsCheck, type SpineDnsCheckResult } from '@/lib/spine/client';

export type DnsCheckResult = SpineDnsCheckResult;

/** What the browser gets: the facts Spine found, nothing more. */
export interface DnsCheckSummary {
  result: DnsCheckResult;
  reason: string | null;
  domain: string | null;
  expectedAddress: string | null;
  resolvers: string[];
  /** Per name: the public answer and what each of the network's DNS servers said. */
  names: Array<{
    name: string;
    result: DnsCheckResult;
    publicAddresses: string[];
    resolvers: Array<{ resolver: string; result: DnsCheckResult; addresses: string[]; rcode: string | null; error: string | null }>;
  }>;
  checkedAt: string;
}

const RESULTS: readonly DnsCheckResult[] = ['ok', 'private-answer-dropped', 'no-answer', 'wrong-address', 'unavailable'];
/** A result older than one missed heartbeat (6 h) is asked again. */
export const DNS_CHECK_MAX_AGE_MS = 7 * 60 * 60 * 1000;
/**
 * A finding is asked again sooner: right after the record moves, the router and the public resolvers may still have
 * the old address cached, and the owner fixing the router should see it without waiting for the next heartbeat.
 */
export const DNS_CHECK_FINDING_MAX_AGE_MS = 10 * 60 * 1000;
/** After Spine failed or did not answer, pages do not ask again for this long (each try may wait the full timeout). */
export const DNS_CHECK_FAILURE_PAUSE_MS = 60 * 1000;

type Store = { summary: DnsCheckSummary; at: number } | null;
const holder = globalThis as typeof globalThis & {
  __youeyeDnsCheck?: Store;
  __youeyeDnsCheckInFlight?: Promise<DnsCheckSummary | null> | null;
  __youeyeDnsCheckFailedAt?: number | null;
};

const result = (value: unknown): DnsCheckResult =>
  RESULTS.includes(value as DnsCheckResult) ? (value as DnsCheckResult) : 'unavailable';
const text = (value: unknown, max = 256): string | null =>
  typeof value === 'string' && value.length > 0 ? value.slice(0, max) : null;
const strings = (value: unknown, max = 16): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max).map((item) => item.slice(0, 64)) : [];
const list = (value: unknown, max: number): unknown[] => (Array.isArray(value) ? value.slice(0, max) : []);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Reads Spine's report; anything it does not recognise becomes `unavailable`, never a finding. */
export function summarizeDnsCheck(report: SpineDnsCheck | unknown): DnsCheckSummary {
  const body = record(report);
  const known = body.schema === 'youeye.dns-check.v1';
  return {
    result: known ? result(body.result) : 'unavailable',
    reason: known ? text(body.reason, 64) : 'unknown-report',
    domain: text(body.domain, 253),
    expectedAddress: text(body.expected_address, 64),
    resolvers: strings(body.resolvers, 3),
    names: known
      ? list(body.names, 4).map((entry) => {
          const name = record(entry);
          return {
            name: text(name.name, 253) ?? '',
            result: result(name.result),
            publicAddresses: strings(record(name.public).addresses),
            resolvers: list(name.resolvers, 3).map((value) => {
              const lookup = record(value);
              return {
                resolver: text(lookup.resolver, 64) ?? '',
                result: result(lookup.result),
                addresses: strings(lookup.addresses),
                rcode: text(lookup.rcode, 16),
                error: text(lookup.error, 32),
              };
            }),
          };
        })
      : [],
    checkedAt: text(body.checked_at, 40) ?? new Date().toISOString(),
  };
}

/**
 * Asks Spine now (one request at a time). A Spine without the route or a failed request keeps the last result.
 * `fresh` is the owner's "check again": Spine then reuses only a result a few seconds old.
 */
export async function refreshDnsCheck({ fresh = false }: { fresh?: boolean } = {}): Promise<DnsCheckSummary | null> {
  if (holder.__youeyeDnsCheckInFlight) return holder.__youeyeDnsCheckInFlight;
  const run = (async () => {
    try {
      const summary = summarizeDnsCheck(await spineClient.getDnsCheck(fresh));
      holder.__youeyeDnsCheck = { summary, at: Date.now() };
      holder.__youeyeDnsCheckFailedAt = null;
      return summary;
    } catch {
      holder.__youeyeDnsCheckFailedAt = Date.now();
      return holder.__youeyeDnsCheck?.summary ?? null;
    }
  })();
  holder.__youeyeDnsCheckInFlight = run;
  try {
    return await run;
  } finally {
    holder.__youeyeDnsCheckInFlight = null;
  }
}

/** Whether the stored result should be asked again (maxAgeMs, shorter for a finding; not right after a failure). */
function stale(maxAgeMs: number): boolean {
  const failedAt = holder.__youeyeDnsCheckFailedAt;
  if (failedAt && Date.now() - failedAt < DNS_CHECK_FAILURE_PAUSE_MS) return false;
  const stored = holder.__youeyeDnsCheck;
  if (!stored) return true;
  const finding = stored.summary.result !== 'ok' && stored.summary.result !== 'unavailable';
  const limit = finding ? Math.min(maxAgeMs, DNS_CHECK_FINDING_MAX_AGE_MS) : maxAgeMs;
  return Date.now() - stored.at >= limit;
}

/** The last result when it is young enough, else a new one (waits for Spine). */
export async function currentDnsCheck(maxAgeMs = DNS_CHECK_MAX_AGE_MS): Promise<DnsCheckSummary | null> {
  if (!stale(maxAgeMs)) return holder.__youeyeDnsCheck?.summary ?? null;
  return refreshDnsCheck();
}

/** The last result at once (null before the first), asking Spine in the background when it is old: for pages that must not wait. */
export function peekDnsCheck(maxAgeMs = DNS_CHECK_MAX_AGE_MS): DnsCheckSummary | null {
  if (stale(maxAgeMs)) void refreshDnsCheck();
  return holder.__youeyeDnsCheck?.summary ?? null;
}

/** For tests. */
export function forgetDnsCheck(): void {
  holder.__youeyeDnsCheck = null;
  holder.__youeyeDnsCheckInFlight = null;
  holder.__youeyeDnsCheckFailedAt = null;
}

/** Which message a page shows for a result: `null` shows none (nothing was checked, or the page says it already). */
export type DnsCheckNoticeKind = 'ok' | 'dropped' | 'wrong-address' | 'no-answer';

/**
 * `allResults`: the page has no other DNS advice (YouEye Names, Settings). Without it (the setup page's own-domain
 * paths, which already tell the owner to use this server as DNS) only the router dropping the answer and a wrong
 * address are shown.
 */
export function dnsCheckNoticeKind(summary: DnsCheckSummary | null, { allResults }: { allResults: boolean }): DnsCheckNoticeKind | null {
  switch (summary?.result) {
    case 'private-answer-dropped': return 'dropped';
    case 'wrong-address': return 'wrong-address';
    case 'no-answer': return allResults ? 'no-answer' : null;
    case 'ok': return allResults ? 'ok' : null;
    default: return null;
  }
}

/** The addresses the network's DNS servers gave for the first name that came back wrong. */
export function wrongAddresses(summary: DnsCheckSummary): string[] {
  for (const name of summary.names) {
    for (const lookup of name.resolvers) if (lookup.result === 'wrong-address' && lookup.addresses.length) return lookup.addresses;
  }
  return [];
}
