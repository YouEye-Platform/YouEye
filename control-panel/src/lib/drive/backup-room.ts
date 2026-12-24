/** Under this share of a storage location free, older versions pause there (versions.ts). */
export const VERSIONS_PAUSE_BELOW = 0.1;

/** A storage location Time Machine disks are on, or would be made on. */
export interface BackupRoom {
  people: number;
  used: number;
  free: number;
  /** The whole location; null when it isn't known. */
  size: number | null;
  /** Older versions are kept there. */
  versions: boolean;
}

/**
 * What a limit per person would do where the disks are, once each is full: null when there is room for all of them.
 * `free` is what is free now on the fullest such location; `pausesVersions`: too little would be left somewhere for
 * older versions to go on.
 */
export function tightRoom(rooms: readonly BackupRoom[], limit: number): { free: number; pausesVersions: boolean } | null {
  const tight = rooms.map(room => {
    const left = room.free - (limit * room.people - room.used);
    return { free: room.free, over: left < 0, pauses: room.versions && room.size !== null && left < room.size * VERSIONS_PAUSE_BELOW };
  }).filter(room => room.over || room.pauses);
  if (!tight.length) return null;
  return { free: Math.min(...tight.map(room => room.free)), pausesVersions: tight.some(room => room.pauses) };
}
