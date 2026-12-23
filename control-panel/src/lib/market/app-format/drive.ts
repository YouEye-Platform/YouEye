/**
 * `drive:` (docs/app-manifest.md, "Files in Drive"): how Drive shows a person's own files in an app, read with the
 * person's own key (`api.auth`), so each person sees there what the app shows them. Declared once; Drive itself has no
 * code for any app.
 *
 * - `webdav`: an app that serves its files over WebDAV (Nextcloud): read, and with `write: true` changed too.
 * - `tree`: an app with only a JSON API (Immich, Paperless-ngx): folders made from its lists, each file downloaded from
 *   the app; files may be sent to the app (`upload`) and deleted (`delete`, the app's own trash where it has one).
 * - `view`: how Drive's pages show them: `files` (a list), `photos` (a list with the date each picture was
 *   taken) or `documents` (a list with titles, dates and tags).
 *
 * The strict parser checks every rule below; an installed app's frozen copy is read with `readDriveDeclaration`, which
 * gives null for anything this YouEye can't read (the app then has no folder in Drive), so the app itself always loads.
 */
import { z } from 'zod/v4';
import { isRelativeHttpPath, xobject } from './schema';
import { variableReferences } from './variables';

/** At most this many top folders in a `tree`. */
export const MAX_DRIVE_TREE = 8;
/** A list's fixed JSON body, as JSON, at most. */
export const MAX_DRIVE_BODY_BYTES = 4096;
export const DRIVE_VIEWS = ['files', 'photos', 'documents'] as const;

/** `$` (the answer itself) or a dotted path into it (`assets.items`, `exifInfo.fileSizeInByte`, `results.0.id`). */
const DOT_PATH = /^(\$|[A-Za-z0-9_-]{1,64}(\.[A-Za-z0-9_-]{1,64}){0,7})$/;
const FORBIDDEN_PARTS = new Set(['__proto__', 'constructor', 'prototype']);
const DotPath = z.string().regex(DOT_PATH, 'a field is $ or a dotted path (a.b.c)')
  .refine((value) => !value.split('.').some((part) => FORBIDDEN_PARTS.has(part)), 'a field may not name __proto__, constructor or prototype');

/** A path on the app with `${…}` and `{id}`/`{dir}` places, no query (that is `query:`). */
function isDrivePath(value: string): boolean {
  const plain = value.replace(/\$\{[^}]*\}/g, 'x').replace(/\{(id|dir)\}/g, 'x');
  return value.length <= 500 && isRelativeHttpPath(plain) && !/[?#{}]/.test(plain);
}
const DrivePath = z.string().refine(isDrivePath, 'must be a path on the app (no query: use query:), with ${…} and {id} places only');
/** A page in the app (`open`): a path, and a query whose values may hold places (`/apps/files/files?dir={dir}`). */
function isDriveLink(value: string): boolean {
  const at = value.indexOf('?');
  if (at < 0) return isDrivePath(value);
  const query = value.slice(at + 1).replace(/\$\{[^}]*\}/g, 'x').replace(/\{(id|dir)\}/g, 'x');
  return isDrivePath(value.slice(0, at)) && value.length <= 500 && /^[A-Za-z0-9_.~%=&+[\]-]*$/.test(query);
}
const DriveLink = z.string().refine(isDriveLink, 'must be a page of the app: a path, and a query (?a=b) with ${…}, {id} and {dir} places only');
const Query = z.record(z.string().regex(/^[A-Za-z0-9_.\-[\]]{1,64}$/), z.string().max(500));
const Body = z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.unknown());

/** A list in the app's API: where its items are and which of their fields Drive shows. */
const ListShape = {
  path: DrivePath,
  /** GET (default), or POST with a JSON `body` (a search). */
  method: z.enum(['GET', 'POST']).optional(),
  query: Query.optional(),
  body: Body.optional(),
  /** Where the list is in the answer. */
  items: DotPath,
  id: DotPath,
  name: DotPath,
  changed: DotPath.optional(),
  /** Paging: the field with the next page's address (same app only), or a page number sent as `param`. */
  next: DotPath.optional(),
  page: xobject({ param: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), start: z.number().int().min(0).max(1).optional(),
    in: z.enum(['query', 'body']).optional() }).optional(),
  /** The item's own page in the app ("Open in <app>"), on the app's web address: `{id}` is the item's id. */
  open: DriveLink.optional(),
};
const FolderList = xobject(ListShape);
const FileList = xobject({
  ...ListShape,
  title: DotPath.optional(),
  size: DotPath.optional(),
  /** When the picture or video was taken (the date the photos view shows). */
  taken: DotPath.optional(),
  /** The file's media type, when the app says it. */
  type: DotPath.optional(),
  /** The item's tags: a list of names, or of ids that `tag_names` turns into names. */
  tags: DotPath.optional(),
  tag_names: FolderList.optional(),
  /** The size, when the list has none: a GET per file (4 at a time). */
  stat: xobject({ path: DrivePath, size: DotPath }).optional(),
  download: DrivePath,
  download_query: Query.optional(),
  thumbnail: DrivePath.optional(),
  thumbnail_query: Query.optional(),
  /** Delete one item (to the app's own trash where it has one); a JSON `body` may name it (`{ ids: ['{id}'] }`). */
  delete: xobject({ method: z.enum(['DELETE', 'POST', 'PUT']).optional(), path: DrivePath, body: Body.optional() }).optional(),
});
/** Sending a file to the app (a form with the file in `field`). */
const Upload = xobject({
  path: DrivePath,
  method: z.enum(['POST', 'PUT']).optional(),
  field: z.string().regex(/^[A-Za-z0-9_.[\]-]{1,64}$/),
  /** More form fields; `${file.name}`, `${file.size}`, `${file.changed}`, `${file.type}` are the file's. */
  form: z.record(z.string().regex(/^[A-Za-z0-9_.[\]-]{1,64}$/), z.string().max(500)).optional(),
  /** The media types the app takes (`image/*`, `application/pdf`); any when none. */
  types: z.array(z.string().regex(/^[a-z]+\/([a-z0-9.+-]+|\*)$/)).min(1).max(32).optional(),
});
const FolderName = z.string().min(1).max(64)
  .refine((value) => value.trim() === value && !/[\u0000-\u001f\u007f/\\]/.test(value) && !value.startsWith('.'),
    'a folder name is 1–64 printable characters, no "/" or "\\", not starting with "." or a space');
const TreeEntry = xobject({
  folder: FolderName,
  /** One folder per item of this list (an album, a tag) under `folder`. */
  each: FolderList.optional(),
  files: FileList,
  upload: Upload.optional(),
});
export const DriveSchema = xobject({
  /** The `api.auth` entry whose key Drive sends: a person's own key (principal: user, provision: setup or manual). */
  auth: z.string().regex(/^[a-z0-9-]{1,40}$/),
  /** The folder's name in Drive (default the app's name). */
  name: FolderName.optional(),
  view: z.enum(DRIVE_VIEWS).optional(),
  webdav: xobject({
    path: DrivePath,
    /** basic scheme: the user name sent with the key (default the person's YouEye user name). */
    user: z.string().min(1).max(200).optional(),
    write: z.boolean().optional(),
    /** A folder's page in the app: `{dir}` is the folder's path under `path`. */
    open: DriveLink.optional(),
  }).optional(),
  tree: z.array(TreeEntry).min(1).max(MAX_DRIVE_TREE).optional(),
});

export type DriveDeclaration = z.infer<typeof DriveSchema>;
export type DriveFileList = z.infer<typeof FileList>;
export type DriveFolderList = z.infer<typeof FolderList>;
export type DriveTreeEntry = z.infer<typeof TreeEntry>;

/** The variables a `drive:` value may hold: the person's vault values (never the key itself) and who they are. */
const DRIVE_VARIABLE = /^(vault\.[a-z0-9_]{1,40}|person\.sub|person\.username)$/;
const FILE_VARIABLE = /^file\.(name|size|changed|type)$/;

/** Every string under `value` with its path. */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') yield [path, value];
  else if (Array.isArray(value)) for (const [index, item] of value.entries()) yield* strings(item, `${path}[${index}]`);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('x-')) continue;
      yield* strings(key.includes('{') ? key : undefined, `${path}.${key}`);
      yield* strings(item, `${path}.${key}`);
    }
  }
}

/** The places of a list a `{id}` may stand in, and what it is there. */
function idProblems(list: Record<string, unknown> | undefined, at: string, ids: { list: boolean; item: boolean }): string[] {
  if (!list) return [];
  const issues: string[] = [];
  const itemPlaces = new Set(['download', 'download_query', 'stat', 'thumbnail', 'thumbnail_query', 'open', 'delete']);
  for (const [key, value] of Object.entries(list)) {
    if (key === 'tag_names') {
      issues.push(...idProblems(value as Record<string, unknown>, `${at}.tag_names`, { list: false, item: false }));
      continue;
    }
    const allowed = itemPlaces.has(key) ? ids.item : ids.list;
    for (const [path, text] of strings(value, `${at}.${key}`)) {
      if (/\{dir\}/.test(text)) issues.push(`${path}: {dir} is only for webdav.open`);
      if (!allowed && /\{id\}/.test(text)) {
        issues.push(`${path}: {id} stands only for an item's id: in a files list's download, stat, thumbnail, open and delete,`
          + ' in an each list\'s open, and (the folder\'s id) in a files list under each');
      }
    }
  }
  return issues;
}

/**
 * What the strict parser refuses in `drive:` beyond its shape: both or neither of webdav and tree, an `auth` that is
 * not a person's own key, a `{id}` where no item stands, variables Drive does not fill in, and options that do not
 * go together.
 */
export function driveProblems(app: { drive?: unknown; api?: { auth?: Array<{ id: string; principal: string; provision: string; scheme: string }> } }): string[] {
  if (app.drive === undefined) return [];
  const parsed = DriveSchema.safeParse(app.drive);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `drive${issue.path.length ? `.${issue.path.join('.')}` : ''}: ${issue.message}`);
  }
  const drive = parsed.data;
  const issues: string[] = [];
  if (Boolean(drive.webdav) === Boolean(drive.tree)) issues.push('drive: one of webdav or tree');
  const auth = app.api?.auth?.find((entry) => entry.id === drive.auth);
  if (!auth) issues.push(`drive.auth: "${drive.auth}" is not an api.auth id of this app`);
  else if (auth.principal !== 'user' || (auth.provision !== 'setup' && auth.provision !== 'manual')) {
    issues.push(`drive.auth: "${drive.auth}" is not a person's own key (principal: user, provision: setup or manual)`);
  }
  if (drive.webdav?.user !== undefined && auth && auth.scheme !== 'basic') {
    issues.push('drive.webdav.user: a user name is sent only with the basic scheme');
  }
  for (const [path, text] of strings(drive, 'drive')) {
    for (const name of variableReferences(text)) {
      const inForm = /^drive\.tree\[\d+\]\.upload\.form\./.test(path);
      if (name === 'vault.key') issues.push(`${path}: \${vault.key} is the key itself: Drive sends it only in the auth header`);
      else if (!DRIVE_VARIABLE.test(name) && !(inForm && FILE_VARIABLE.test(name))) {
        issues.push(`${path}: \${${name}} is not filled in here (drive: takes \${vault.<name>}, \${person.sub} and \${person.username}`
          + `${inForm ? ', and ${file.name}, ${file.size}, ${file.changed}, ${file.type} in upload.form' : ''})`);
      }
    }
  }
  if (drive.webdav) {
    for (const [path, text] of strings({ path: drive.webdav.path, user: drive.webdav.user }, 'drive.webdav')) {
      if (/\{(id|dir)\}/.test(text)) issues.push(`${path}: {id} and {dir} are only for webdav.open ({dir})`);
    }
    if (drive.webdav.open && /\{id\}/.test(drive.webdav.open)) issues.push('drive.webdav.open: {dir} is a folder\'s path; there is no {id}');
  }
  const folders = new Set<string>();
  for (const [index, entry] of (drive.tree ?? []).entries()) {
    const at = `drive.tree[${index}]`;
    if (folders.has(entry.folder.toLowerCase())) issues.push(`${at}.folder: "${entry.folder}" is used twice`);
    folders.add(entry.folder.toLowerCase());
    issues.push(...idProblems(entry.each as Record<string, unknown> | undefined, `${at}.each`, { list: false, item: true }));
    issues.push(...idProblems(entry.files as Record<string, unknown>, `${at}.files`, { list: Boolean(entry.each), item: true }));
    if (entry.upload) {
      if (entry.each) issues.push(`${at}.upload: a file is sent to a folder of files, not to one made of each`);
      for (const [path, text] of strings(entry.upload, `${at}.upload`)) {
        if (/\{(id|dir)\}/.test(text)) issues.push(`${path}: {id} has no item to stand for in upload`);
      }
    }
    for (const [where, list] of [['each', entry.each], ['files', entry.files], ['files.tag_names', entry.files.tag_names]] as const) {
      if (!list) continue;
      if (list.body !== undefined && list.method !== 'POST') issues.push(`${at}.${where}.body: a body is sent with method: POST only`);
      if (list.page?.in === 'body' && list.method !== 'POST') issues.push(`${at}.${where}.page.in: body needs method: POST`);
      if (list.next !== undefined && list.page !== undefined) issues.push(`${at}.${where}: next or page, not both`);
      if (list.body !== undefined && Buffer.byteLength(JSON.stringify(list.body), 'utf8') > MAX_DRIVE_BODY_BYTES) {
        issues.push(`${at}.${where}.body: at most ${MAX_DRIVE_BODY_BYTES} bytes as JSON`);
      }
    }
    if (entry.files.tag_names && !entry.files.tags) issues.push(`${at}.files.tag_names: names for tags need tags:`);
  }
  return issues;
}

/**
 * The declaration of an installed app (its frozen copy) as this YouEye reads it: null when there is none, or when it
 * holds something this YouEye does not know or that breaks a rule (a newer format, a frozen copy from before a rule).
 * Drive then shows no folder for the app; the app itself is unaffected.
 */
export function readDriveDeclaration(app: { drive?: unknown; api?: Parameters<typeof driveProblems>[0]['api'] }): DriveDeclaration | null {
  if (app.drive === undefined || app.drive === null) return null;
  if (driveProblems(app).length > 0) return null;
  const parsed = DriveSchema.safeParse(app.drive);
  return parsed.success ? parsed.data : null;
}
