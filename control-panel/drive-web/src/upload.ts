import { call, DriveError, signInAgain, type Listing } from './api';
import { leftBehind } from './format';

/**
 * Uploads in pieces (Drive's /api/uploads): a big file survives a phone that sleeps or a network that drops. Each
 * piece is sent at the offset Drive has; after a break the page asks where it stands and carries on from there.
 * Files go one after another; folders dropped on the page are made first.
 */

export interface Job {
  key: number;
  file: File;
  /** The folder it goes in ("/home/Documents"). */
  dir: string;
  /** What people see for that folder ("Documents"). */
  dirName: string;
  /** It is the new version of a file shared with the person: `dir` is that file, `dirName` its name. */
  replace?: boolean;
  sent: number;
  state: 'waiting' | 'sending' | 'retrying' | 'done' | 'failed' | 'cancelled';
  error?: string;
  id?: string;
  path?: string;
}

type Listener = () => void;

const PIECE = 32 << 20;
const RETRIES = 12;

let jobs: Job[] = [];
let next = 1;
let running = false;
let maxPiece = 64 << 20;
const listeners = new Set<Listener>();
let current: XMLHttpRequest | null = null;
let csrfToken = '';
/** Called when a file lands in a folder, so the page can show it. */
let landed: (dir: string) => void = () => {};

export function setupUploads(options: { csrf: string; maxPiece: number; onLanded: (dir: string) => void }) {
  csrfToken = options.csrf;
  maxPiece = options.maxPiece || maxPiece;
  landed = options.onLanded;
}

export function subscribe(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function changed() {
  jobs = [...jobs];
  for (const listener of listeners) listener();
}

export function uploadJobs() {
  return jobs;
}

export function busy() {
  return jobs.some(job => job.state === 'waiting' || job.state === 'sending' || job.state === 'retrying');
}

/** Forget the finished ones (the toast was closed). */
export function clearFinished() {
  jobs = jobs.filter(job => job.state === 'waiting' || job.state === 'sending' || job.state === 'retrying');
  changed();
}

export function enqueue(files: Array<{ file: File; dir: string; dirName: string; replace?: boolean }>) {
  for (const { file, dir, dirName, replace } of files) {
    jobs.push({ key: next++, file, dir, dirName, replace, sent: 0, state: 'waiting' });
  }
  changed();
  void run();
}

/** Deletes an upload's part. While the piece just stopped still holds it, Drive deletes it once that piece ends; a
 * network that drops is asked again. */
async function drop(id: string) {
  for (let tries = 0; tries < 4; tries++) {
    try {
      await call('DELETE', `/api/uploads/${encodeURIComponent(id)}`, undefined, CALL_MS);
      return;
    } catch (error) {
      if (!(error instanceof DriveError && (error.code === 'busy' || retryable(error)))) return;
      await pause(5000);
    }
  }
}

/**
 * The file this upload put in its folder, when Drive no longer knows the upload (gone an hour after its finish, whose
 * answer the page never got): a file of its name, or the free name Drive gives ("Video (2).mp4"), with its size and
 * its date. Null when there is none, so the upload starts again. A folder that can't be listed throws.
 */
export async function landedAlready(job: Pick<Job, 'dir' | 'file' | 'replace'>): Promise<string | null> {
  // A new version sent again only puts the same file there again.
  if (job.replace) return null;
  let listing: Listing;
  try {
    listing = await call<Listing>('GET', `/api/files?path=${encodeURIComponent(job.dir)}`, undefined, CALL_MS);
  } catch (error) {
    // The folder itself gone: the file can't be there.
    if (error instanceof DriveError && error.code === 'not_found') return null;
    throw error;
  }
  const found = listing.entries.find(entry => !entry.dir && sameUpload(entry, job.file));
  return found ? `${listing.path.replace(/\/$/, '')}/${found.name}` : null;
}

/** An entry that is this file put in place: its name or a free name of it, its size, its date to the second. */
export function sameUpload(entry: { name: string; size: number; modified: string }, file: { name: string; size: number; lastModified: number }) {
  // (A Mac writes an accent as a mark of its own; an app may keep the letter as one character.)
  const [name, shown] = [file.name.normalize('NFC'), entry.name.normalize('NFC')];
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const named = shown === name || (shown.startsWith(`${base} (`) && shown.endsWith(`)${ext}`)
    && /^\d+$/.test(shown.slice(base.length + 2, shown.length - ext.length - 1)));
  const second = (when: number) => Math.floor(when / 1000);
  return named && entry.size === file.size && second(Date.parse(entry.modified)) === second(file.lastModified);
}

/**
 * Where Drive has a known upload: 'done' when it finished meanwhile; with no id left when Drive no longer knows it and
 * the file is not in its folder. Any other failure keeps the upload and counts as a break, so a status call that fails
 * once never throws away what Drive holds.
 */
export async function lookup(job: Job, setAt: (offset: unknown) => void): Promise<'done' | 'on'> {
  try {
    const state = await call<{ offset: number; path?: string }>('GET', `/api/uploads/${encodeURIComponent(job.id!)}`, undefined, CALL_MS);
    // Finished already: the answer to the finish was lost on the way.
    if (state.path) {
      done(job, state.path);
      return 'done';
    }
    setAt(state.offset);
    return 'on';
  } catch (error) {
    if (!(error instanceof DriveError && error.code === 'not_found')) throw new DriveError('network', 0);
  }
  let path: string | null;
  try {
    path = await landedAlready(job);
  } catch {
    throw new DriveError('network', 0);
  }
  if (path) {
    done(job, path);
    return 'done';
  }
  job.id = undefined;
  setAt(0);
  return 'on';
}

export function cancelAll() {
  for (const job of jobs) {
    if (job.state === 'waiting' || job.state === 'sending' || job.state === 'retrying') {
      job.state = 'cancelled';
      if (job.id) void drop(job.id);
    }
  }
  current?.abort();
  changed();
}

export function retryFailed() {
  for (const job of jobs) {
    if (job.state === 'failed') {
      job.state = 'waiting';
      job.error = undefined;
    }
  }
  changed();
  void run();
}

/** Read again after an await: Cancel may have changed it meanwhile. */
const cancelled = (job: Job) => job.state === 'cancelled';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const job = jobs.find(entry => entry.state === 'waiting');
      if (!job) break;
      await send(job);
      changed();
    }
  } finally {
    running = false;
  }
}

/** A piece with no progress this long is given up (a half-open connection after a phone slept or the Wi-Fi changed). */
const STALL_MS = 60_000;
/** Waits on a piece Drive is still taking (409 busy) before it counts as a break. */
const BUSY_WAITS = 120;

/** Retried after a pause: the network, a sleeping phone, Drive or its proxy restarting. Drive's own answers are not. */
const retryable = (error: unknown) => error instanceof DriveError
  && (error.code === 'network' || error.status === 502 || error.status === 503 || error.status === 504);

function sendPiece(job: Job, offset: number, piece: Blob): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    current = request;
    let moved = Date.now();
    const watch = setInterval(() => {
      if (Date.now() - moved > STALL_MS) request.abort();
    }, 5000);
    let stalled = false;
    request.open('PUT', `/api/uploads/${encodeURIComponent(job.id!)}`);
    request.setRequestHeader('X-Drive-CSRF', csrfToken);
    request.setRequestHeader('Upload-Offset', String(offset));
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.upload.onprogress = event => {
      moved = Date.now();
      job.sent = offset + event.loaded;
      changed();
    };
    request.onprogress = () => { moved = Date.now(); };
    request.onloadend = () => {
      clearInterval(watch);
      if (current === request) current = null;
    };
    request.onload = () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(request.responseText); } catch { /* not JSON */ }
      resolve({ status: request.status, body });
    };
    request.onerror = () => reject(new DriveError('network', 0));
    request.onabort = () => {
      stalled = !cancelled(job);
      reject(new DriveError(stalled ? 'network' : 'cancelled', 0));
    };
    request.send(piece);
  });
}

/** Start, status and finish calls answer at once; one with no answer by then is a dropped connection. */
const CALL_MS = 60_000;

function done(job: Job, path: string) {
  job.path = path;
  // Drive has the file now, even when Cancel was pressed while it was being put in place.
  job.state = 'done';
  job.sent = job.file.size;
  changed();
  landed(job.dir);
}

async function send(job: Job) {
  job.state = 'sending';
  changed();
  let tries = 0;
  let busyWaits = 0;
  /** Finishes that ended in a failure: nothing in between starts this count again, or a send that always fails after a
   *  while would go on forever. */
  let failedFinishes = 0;
  const piece = Math.min(PIECE, maxPiece);
  /** Where Drive has the upload, from its own answers; job.sent also counts a piece on its way, for the progress. */
  let at = 0;
  const setAt = (offset: unknown) => {
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0 && offset <= job.file.size) at = offset;
    job.sent = at;
  };
  const busyWait = async () => {
    if (++busyWaits > BUSY_WAITS) throw new DriveError('network', 0);
    await pause(1000);
  };
  // Try again after a failure carries on an upload Drive has: first ask where it stands (it may have finished).
  let resumed = !!job.id;
  for (;;) {
    if (cancelled(job)) return;
    try {
      if (resumed && job.id) {
        resumed = false;
        if (await lookup(job, setAt) === 'done') return;
      }
      if (!job.id) {
        const started = await call<{ id: string }>('POST', '/api/uploads', {
          path: job.dir, name: job.file.name, size: job.file.size, modified: job.file.lastModified, ...(job.replace ? { replace: true } : {}) }, CALL_MS);
        job.id = started.id;
        setAt(0);
        if (cancelled(job)) {
          // Cancelled while Drive made it: its part goes too.
          void drop(job.id);
          return;
        }
      }
      while (at < job.file.size) {
        if (cancelled(job)) return;
        const end = Math.min(at + piece, job.file.size);
        const answer = await sendPiece(job, at, job.file.slice(at, end));
        if (answer.status === 401) signInAgain();
        if (answer.status === 200) {
          setAt(answer.body.offset);
          tries = 0;
          busyWaits = 0;
        } else if (answer.status === 409 && answer.body.error === 'offset' || answer.status === 400 && answer.body.error === 'cut') {
          // Drive has more or less than the page thought (a piece cut off or sent twice): go on from where it is.
          setAt(answer.body.offset);
        } else if (answer.status === 409 && answer.body.error === 'busy') {
          setAt(at);
          await busyWait();
        } else {
          setAt(at);
          throw new DriveError(typeof answer.body.error === 'string' ? answer.body.error : 'other', answer.status);
        }
        changed();
      }
      let finished: { path: string };
      try {
        finished = await call<{ path: string }>('POST', `/api/uploads/${encodeURIComponent(job.id)}/finish`, undefined, CALL_MS);
      } catch (error) {
        // A piece sent before a break still arriving (busy), or Drive has less than the page thought: go on.
        if (error instanceof DriveError && error.status === 409 && error.code === 'busy') {
          // Drive is still sending the file on to an app, however long that takes (it ends by itself when the app
          // stops taking it): not a break.
          if (error.body.sending === true) {
            tries = 0;
            busyWaits = 0;
            await pause(1000);
          } else await busyWait();
          continue;
        }
        if (error instanceof DriveError && error.status === 409 && error.code === 'offset' && typeof error.body.offset === 'number') {
          setAt(error.body.offset);
          continue;
        }
        if (error instanceof DriveError && error.status > 0) failedFinishes++;
        throw error;
      }
      done(job, finished.path);
      return;
    } catch (error) {
      const code = error instanceof DriveError ? error.code : 'other';
      if (cancelled(job) || code === 'cancelled') return;
      // A dropped network or a sleeping phone: wait, ask Drive where the upload stands, carry on.
      if (retryable(error) && tries < RETRIES && failedFinishes <= RETRIES) {
        tries++;
        busyWaits = 0;
        job.state = 'retrying';
        setAt(at);
        changed();
        await pause(Math.min(30000, 1000 * 2 ** Math.min(Math.max(tries, failedFinishes), 5)));
        if (job.state !== 'retrying') return;
        job.state = 'sending';
        // Ask where it stands first; when that fails too, the next try asks again.
        if (job.id) resumed = true;
        continue;
      }
      job.state = 'failed';
      job.error = code;
      setAt(at);
      // Drive refused it (no space, the folder gone): its part goes; Try again starts it afresh.
      if (job.id && !retryable(error)) {
        void drop(job.id);
        job.id = undefined;
      }
      changed();
      return;
    }
  }
}

/** What was dropped on a folder that takes files alone (an app's list): the files, and the names of the folders. */
export function droppedFlat(items: DataTransferItemList): { files: File[]; folders: string[] } {
  const files: File[] = [];
  const folders: string[] = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) {
      folders.push(entry.name);
      continue;
    }
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return { files, folders };
}

/** A name Drive's lists hide: one that starts with a dot, or what a computer leaves behind. Where they show dot names
 * (`dots`: some apps' folders), only the latter. */
export function hiddenName(name: string, dots = false): boolean {
  return (!dots && name.startsWith('.')) || leftBehind(name);
}

/** The files of a drop, folders included (made in Drive first), and the names left out: those Drive's lists hide. */
export async function droppedFiles(items: DataTransferItemList, dir: string,
  mkdir: (path: string) => Promise<void>, dots = false): Promise<{ files: Array<{ file: File; dir: string }>; hidden: string[] }> {
  const entries = [...items].map(item => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => !!entry);
  const out: Array<{ file: File; dir: string }> = [];
  const hidden: string[] = [];
  const fileOf = (entry: FileSystemFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject));
  const children = async (entry: FileSystemDirectoryEntry) => {
    const reader = entry.createReader();
    const all: FileSystemEntry[] = [];
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return all;
      all.push(...batch);
    }
  };
  const walk = async (entry: FileSystemEntry, into: string) => {
    if (hiddenName(entry.name, dots)) {
      hidden.push(entry.name);
      return;
    }
    if (entry.isFile) {
      out.push({ file: await fileOf(entry as FileSystemFileEntry), dir: into });
    } else if (entry.isDirectory) {
      const folder = `${into.replace(/\/$/, '')}/${entry.name}`;
      await mkdir(folder);
      for (const child of await children(entry as FileSystemDirectoryEntry)) await walk(child, folder);
    }
  };
  for (const entry of entries) await walk(entry, dir);
  return { files: out, hidden };
}
