/**
 * Pi-hole's first blocklist database on a box with no internet.
 *
 * The pinned image's start script (`/usr/bin/bash_functions.sh`, `migrate_gravity`) runs `pihole -g` when the
 * blocklist database (`/etc/pihole/gravity.db`, kept on the data disk) does not exist yet, before DNS starts (since
 * 2026.12.0 it first creates the empty database with Pi-hole's default list in it, which needs no network). That
 * run first waits for DNS to resolve `github.com` (40 tries, about 7 minutes with no answer), then
 * fails, and the start script's error trap stops the container: a box set up from the offline installer could never
 * start Pi-hole, so its first start never finished.
 *
 * Before a new container's first start, that one line runs `/usr/local/bin/youeye-first-gravity` instead. With the
 * internet it is Pi-hole's own `pihole -g`, unchanged. Without it (no answer to ten lookups three seconds apart, about
 * half a minute to a minute), Pi-hole's own run builds the database at once (its wait for DNS skipped, the lists not
 * yet downloaded; they show as unavailable) and leaves a marker on its data disk. Once the database exists the line is
 * never reached again.
 *
 * Since 2026.12.0 the database exists before that line, so a first start cut short (a power cut, the container made
 * again) would leave a database with no lists downloaded and nothing to download them. So the start script first runs
 * `youeye-first-gravity --check`: it leaves a second marker (GRAVITY_FIRST_RUN) before the database is made, which goes
 * when the first run ends. A start that finds it beside a database made right after it removes that one (Pi-hole has
 * never run on it) and makes it again; an older one, or one changed later, is kept, its lists left to the hourly line. A first run that
 * ends with an error leaves the lists to the hourly line too.
 *
 * An hourly line in Pi-hole's crontab downloads the lists once the internet answers and removes the marker (Pi-hole's
 * weekly update downloads them too). Every new container gets the line before its first start, so a Pi-hole recreated
 * before the box was online (a repair, a System update) still downloads them; without the marker the line does
 * nothing. Like Pi-hole's own weekly line since 2026.12.0, the download and its log run as the `pihole` user, never as
 * root in Pi-hole's own folders (Pi-hole's `pihole -g` runs for that user when `USER` says so). The line holds no
 * single quote: the first-gravity script writes it inside one.
 *
 * As `pihole-update-check.ts`: never fails a deploy and never leaves a broken script. Only the one known line is
 * replaced, and one added before its check for the database, both simple commands; any other form keeps the original
 * script (its first start then waits for the internet as before) and the reason is logged. The tests run `bash -n` on
 * the pinned script.
 */

import { incusDownloadFile, incusUploadFile } from '@/lib/incus/server';

const FUNCTIONS = '/usr/bin/bash_functions.sh';
export const FIRST_GRAVITY = '/usr/local/bin/youeye-first-gravity';
export const GRAVITY_PENDING = '/etc/pihole/youeye-gravity-pending';
/** There while the first database is being made (from before it exists until its first run ends). */
export const GRAVITY_FIRST_RUN = '/etc/pihole/youeye-gravity-first-run';
const RUN = /^(\s*)pihole -g\s*$/;
const NO_DATABASE = /^(\s*)if \[ ! -f "\$\{gravityDBfile\}" \]; then\s*$/;
const CHECK = `${FIRST_GRAVITY} --check "\${gravityDBfile}"`;
const CRONTAB = '/crontab.txt';
/** Once an hour while the marker is there: the lists, when the internet answers, then the marker goes. */
export const HOURLY_GRAVITY_LINE = `17 * * * * [ -e ${GRAVITY_PENDING} ] && timeout 4 getent hosts raw.githubusercontent.com >/dev/null 2>&1 && setpriv --reuid=pihole --regid=pihole --init-groups env USER=pihole HOME=/home/pihole PATH="$PATH:/usr/sbin:/usr/local/bin/" sh -c "pihole -g >/var/log/pihole/pihole_updateGravity.log 2>&1" && rm -f ${GRAVITY_PENDING}`;

export const FIRST_GRAVITY_SCRIPT = `#!/bin/bash
# YouEye: Pi-hole's first blocklist database (Pi-hole's start script runs this in place of \`pihole -g\` when there is
# none). With the internet, Pi-hole's own first run, unchanged. Without it, Pi-hole's own run builds the database at
# once, its wait for DNS skipped and the lists not yet downloaded, and an hourly check downloads them once the internet
# answers.
first_run=${GRAVITY_FIRST_RUN}
pending=${GRAVITY_PENDING}
# Before Pi-hole's start looks for the database: one whose first run never ended (a power cut) is made again.
if [ "$1" = --check ]; then
    if [ -e "\${first_run}" ] && [ -f "$2" ]; then
        # Only one made just after the marker: an older one was there before it, a later one was run on since (a start
        # without this script), and both stay.
        age=$(($(stat -c %Y "$2") - $(stat -c %Y "\${first_run}")))
        if [ "\${age}" -ge 0 ] && [ "\${age}" -lt 600 ]; then
            echo "  [i] The first blocklist database was not finished; it is made again"
            rm -f "$2" "$2-journal"
        else
            touch "\${pending}"
            rm -f "\${first_run}"
        fi
    fi
    [ -z "$2" ] || [ -f "$2" ] || touch "\${first_run}"
    exit 0
fi
# Pi-hole's own run ended: the first run is over, and the hourly check downloads the lists when it failed.
ended() {
    [ "$1" -eq 0 ] || touch "\${pending}"
    rm -f "\${first_run}"
    exit "$1"
}
# The internet answers when any of ten lookups three seconds apart does, so a resolver not up yet in the just-started
# container, or a slow first answer, is not taken for none.
for try in 1 2 3 4 5 6 7 8 9 10; do
    if timeout 4 getent hosts raw.githubusercontent.com >/dev/null 2>&1; then
        pihole -g
        ended $?
    fi
    [ "\${try}" -lt 10 ] && sleep 3
done
echo "  [i] No internet: the blocklist database is built now, its lists download once the internet answers"
touch "\${pending}"
# Gravity runs again as the pihole user: the folder must be readable by it. Only its DNS check (host lookups) is
# answered; any other lookup is the real one.
getent="$(command -v getent)" || { pihole -g; ended $?; }
answer="$(mktemp -d)" || { pihole -g; ended $?; }
chmod 755 "\${answer}"
printf '#!/bin/sh\\n[ "$1" = hosts ] && exit 0\\nexec %s "$@"\\n' "\${getent}" >"\${answer}/getent"
chmod 755 "\${answer}/getent"
PATH="\${answer}:\${PATH}" pihole -g
status=$?
rm -rf "\${answer}"
# The hourly line is put in before the first start (deployPihole); added here too if that edit did not happen.
if ! grep -qF "\${pending} ]" ${CRONTAB}; then
    printf '%s\\n' '${HOURLY_GRAVITY_LINE}' >>${CRONTAB}
    /usr/bin/crontab ${CRONTAB} || echo "  [!] The hourly blocklist check could not be added; Pi-hole's weekly update downloads the lists"
fi
ended "\${status}"
`;

/**
 * The start functions with their one `pihole -g` running the first-gravity script, and its check before they look for
 * the database; null for an unknown form.
 */
export function withFirstGravity(script: string): string | null {
  const lines = script.split('\n');
  if (lines.some(line => line.trim() === FIRST_GRAVITY)) return script;
  const runs = lines.flatMap((line, index) => (RUN.test(line) ? [index] : []));
  if (runs.length !== 1) return null;
  const at = runs[0];
  // migrate_gravity's own branch: the line that says gravity runs now, then the run.
  if (!/Gravity will now be run/.test(lines[at - 1] ?? '')) return null;
  const looks = lines.flatMap((line, index) => (NO_DATABASE.test(line) ? [index] : []));
  if (looks.length !== 1 || looks[0] > at) return null;
  lines[at] = `${lines[at].match(RUN)![1]}${FIRST_GRAVITY}`;
  lines.splice(looks[0], 0, `${lines[looks[0]].match(NO_DATABASE)![1]}${CHECK}`);
  return lines.join('\n');
}

export type PiholeFirstGravityEdit = 'changed' | 'unchanged' | 'kept';

/** Put the first-gravity script in a stopped, new Pi-hole container. Never throws: 'kept' leaves the original. */
export async function prepareFirstGravity(container = 'youeye-pihole'): Promise<PiholeFirstGravityEdit> {
  let current: string;
  try {
    current = (await incusDownloadFile(container, FUNCTIONS)).toString('utf8');
  } catch (error) {
    console.warn(`[Pi-hole] First blocklist run left as it is: ${FUNCTIONS} could not be read (${error instanceof Error ? error.message : error})`);
    return 'kept';
  }
  const edited = withFirstGravity(current);
  if (edited === null) {
    console.warn(`[Pi-hole] First blocklist run left as it is: ${FUNCTIONS} has a form YouEye does not know`);
    return 'kept';
  }
  try {
    // The script first, so the edited line never names a missing file.
    const script = Buffer.from(FIRST_GRAVITY_SCRIPT, 'utf8');
    await incusUploadFile(container, FIRST_GRAVITY, script, { mode: '0755', timeout: 15_000 });
    if (!(await incusDownloadFile(container, FIRST_GRAVITY)).equals(script)) throw new Error(`${FIRST_GRAVITY} did not read back`);
  } catch (error) {
    console.warn(`[Pi-hole] First blocklist run left as it is: ${error instanceof Error ? error.message : error}`);
    return 'kept';
  }
  if (edited === current) return 'unchanged';
  try {
    await incusUploadFile(container, FUNCTIONS, Buffer.from(edited, 'utf8'), { mode: '0755', timeout: 15_000 });
    if ((await incusDownloadFile(container, FUNCTIONS)).toString('utf8') === edited) return 'changed';
    throw new Error('it did not read back');
  } catch (error) {
    console.warn(`[Pi-hole] First blocklist run left as it is: writing ${FUNCTIONS} failed (${error instanceof Error ? error.message : error}); putting the original back`);
    await incusUploadFile(container, FUNCTIONS, Buffer.from(current, 'utf8'), { mode: '0755', timeout: 15_000 })
      .catch(restoreError => console.error(`[Pi-hole] The original ${FUNCTIONS} could not be put back:`, restoreError));
    return 'kept';
  }
}

/** Pi-hole's crontab with the hourly line once (harmless with no marker: it does nothing). */
export function withHourlyGravity(crontab: string): string {
  if (crontab.split('\n').some(line => line.includes(`[ -e ${GRAVITY_PENDING} ]`))) return crontab;
  return `${crontab}${crontab === '' || crontab.endsWith('\n') ? '' : '\n'}${HOURLY_GRAVITY_LINE}\n`;
}

/**
 * Put the hourly line in a stopped, new Pi-hole container's crontab (Pi-hole's start installs `/crontab.txt`), so a
 * Pi-hole recreated while its lists still wait for the internet downloads them within the hour once it answers.
 * Never throws: on any failure the crontab stays as it is (the lists then wait for Pi-hole's weekly update).
 */
export async function prepareHourlyGravity(container = 'youeye-pihole'): Promise<PiholeFirstGravityEdit> {
  let current: string;
  try {
    current = (await incusDownloadFile(container, CRONTAB)).toString('utf8');
  } catch (error) {
    console.warn(`[Pi-hole] Hourly blocklist line left out: ${CRONTAB} could not be read (${error instanceof Error ? error.message : error})`);
    return 'kept';
  }
  const edited = withHourlyGravity(current);
  if (edited === current) return 'unchanged';
  try {
    await incusUploadFile(container, CRONTAB, Buffer.from(edited, 'utf8'), { mode: '0644', timeout: 15_000 });
    if ((await incusDownloadFile(container, CRONTAB)).toString('utf8') === edited) return 'changed';
    throw new Error('it did not read back');
  } catch (error) {
    console.warn(`[Pi-hole] Hourly blocklist line left out: writing ${CRONTAB} failed (${error instanceof Error ? error.message : error}); putting the original back`);
    await incusUploadFile(container, CRONTAB, Buffer.from(current, 'utf8'), { mode: '0644', timeout: 15_000 })
      .catch(restoreError => console.error(`[Pi-hole] The original ${CRONTAB} could not be put back:`, restoreError));
    return 'kept';
  }
}
