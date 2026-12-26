/**
 * An app's own DNS records at Pi-hole, as the ways to take an app off the box need them: a removal, the pass that
 * finishes one, a failed install's rollback and a restore. All of them wait for a free Pi-hole seat (PIHOLE_SEAT_WAIT_MS):
 * nobody watches, and a removal that stopped there would leave the app half removed.
 */

import type { SeatOptions } from './pihole-api';

const WAIT: SeatOptions = { waitForSeat: true };

/** Whether Pi-hole still holds a record of exactly this name. */
export async function hasAppDNSRecords(hostname: string, options: SeatOptions = WAIT): Promise<boolean> {
  const { getCNAMERecords, getDNSRecords } = await import('./pihole-api');
  const [cnames, records] = await Promise.all([getCNAMERecords(options), getDNSRecords(options)]);
  return cnames.some((record) => record.domain === hostname) || records.some((record) => record.domain === hostname);
}

/** Remove every record of exactly this name and read back that none is left; throws otherwise. */
export async function removeAppDNSRecords(hostname: string): Promise<void> {
  const { getCNAMERecords, getDNSRecords, removeCNAMERecord, removeDNSRecord } = await import('./pihole-api');
  for (const record of await getCNAMERecords(WAIT)) {
    if (record.domain === hostname) await removeCNAMERecord(record.domain, record.target, WAIT);
  }
  for (const record of await getDNSRecords(WAIT)) {
    if (record.domain === hostname) await removeDNSRecord(record.ip, record.domain, WAIT);
  }
  if (await hasAppDNSRecords(hostname)) throw new Error('app DNS records remain');
}
