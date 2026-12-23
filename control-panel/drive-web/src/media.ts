import { downloadURL, type Entry } from './api';
import { extension, isImage } from './format';

export type PreviewKind = 'image' | 'video' | 'audio' | 'text';

export function previewKind(entry: Pick<Entry, 'name' | 'dir'>): PreviewKind | null {
  if (entry.dir) return null;
  const ext = extension(entry.name);
  if (isImage(entry.name) || ['heic', 'heif', 'tif', 'tiff'].includes(ext)) return 'image';
  if (['mp4', 'm4v', 'mov', 'webm'].includes(ext)) return 'video';
  if (['mp3', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wav'].includes(ext)) return 'audio';
  if (['txt', 'md', 'log', 'csv'].includes(ext)) return 'text';
  return null;
}

/** Whether Drive shows files of this name itself: opening one stays Drive's until the person picks an app for its type. */
export function driveShows(name: string) {
  return previewKind({ name, dir: false }) !== null;
}

/** A file where it lies: a folder's, or one of Recent's, which come from many folders. */
export interface MediaFile {
  path: string;
  entry: Entry;
  person: string;
}

export function previewFiles(files: MediaFile[]) {
  return files.filter(file => previewKind(file.entry) !== null);
}

export function tracks(files: MediaFile[]) {
  return files.filter(file => previewKind(file.entry) === 'audio');
}

export function neighbour(files: MediaFile[], index: number, delta: number) {
  return files[index + delta] ?? null;
}

export function tileKind(entry: Entry) {
  if (entry.dir) return 'icon';
  return entry.thumb ? 'thumbnail' : previewKind(entry) === 'video' ? 'frame' : 'icon';
}

// Separate private browser cache entries for people whose Home paths look identical.
export function thumbnailURL({ path, entry, person }: MediaFile, size: 's' | 'm') {
  // An app's file: the app's own small picture, in whatever size it has.
  if (entry.thumb === 'app') return `${downloadURL(path, false, entry.id)}&${new URLSearchParams({ thumbnail: '1', v: `${entry.size}-${entry.modified}`, person })}`;
  return '/api/thumbnail?' + new URLSearchParams({ path, size, v: `${entry.size}-${entry.modified}`, person });
}
