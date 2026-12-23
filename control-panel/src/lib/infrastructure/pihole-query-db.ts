/**
 * Pi-hole's query database across a System update of Pi-hole that goes back.
 *
 * A newer FTL migrates `/etc/pihole/pihole-FTL.db` (on the box's Pi-hole volume, so it outlives the container) the
 * moment it starts, and the older FTL refuses the migrated file ("Expected query database version 21 but found 22,
 * database not available", seen going back from 2026.11.0 to 2026.05.0). DNS keeps working, but the query log and the
 * statistics stay off until the file is fixed by hand. So before the container stops for the rebuild, the updater
 * copies the database with SQLite's online backup (consistent while FTL writes), and an update that goes back puts the
 * copy in place in the rebuilt older container and restarts it. An update that holds removes the copy.
 *
 * None of this stops an update or its way back: Pi-hole is the LAN's DNS, and the query log is not worth a DNS outage.
 */

import { execCommand } from '@/lib/incus/server';

const QUERY_DB = '/etc/pihole/pihole-FTL.db';
const COPY = `${QUERY_DB}.before-update`;

/** Copies the query database before the update; true when the copy exists. The container runs. */
export async function copyPiholeQueryDatabase(containerName: string): Promise<boolean> {
  const result = await execCommand(containerName, ['/bin/sh', '-c',
    `rm -f '${COPY}' && { [ ! -f '${QUERY_DB}' ] || pihole-FTL sqlite3 '${QUERY_DB}' ".backup '${COPY}'"; } && [ -f '${COPY}' ]`,
  ], { timeout: 120_000 });
  return result.exitCode === 0;
}

/**
 * Puts the copy back in the older container the update went back to (it runs). The copy is written into the existing
 * file, which keeps the owner and mode FTL needs; the newer FTL's write-ahead log goes with it. True when it was put
 * back: the caller restarts the container so FTL opens it.
 */
export async function restorePiholeQueryDatabase(containerName: string): Promise<boolean> {
  const result = await execCommand(containerName, ['/bin/sh', '-c',
    `[ -f '${COPY}' ] && rm -f '${QUERY_DB}-wal' '${QUERY_DB}-shm' && cat '${COPY}' > '${QUERY_DB}' && rm -f '${COPY}'`,
  ], { timeout: 120_000 });
  return result.exitCode === 0;
}

/** Removes the copy once the new Pi-hole holds. */
export async function dropPiholeQueryDatabaseCopy(containerName: string): Promise<void> {
  await execCommand(containerName, ['rm', '-f', COPY], { timeout: 30_000 });
}
