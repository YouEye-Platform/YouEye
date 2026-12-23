/** Only confirmed losses, never connection failures, paths or secret values. */
export interface MissingAppData {
  volumes: string[];
  database?: true;
  role?: true;
  credential?: true;
}

export function validMissingAppData(value: MissingAppData): boolean {
  return !!value && Object.keys(value).every(key => ['volumes', 'database', 'role', 'credential'].includes(key))
    && Array.isArray(value.volumes) && value.volumes.length <= 1000
    && value.volumes.every(name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
    && new Set(value.volumes).size === value.volumes.length
    && [value.database, value.role, value.credential].every(flag => flag === undefined || flag === true)
    && (!value.role || !!value.database)
    && Boolean(value.volumes.length || value.database || value.credential);
}

export function incompleteDataMessage(appId: string, missing: MissingAppData): string {
  const lost = [...missing.volumes.map(name => `volume ${name}`),
    ...(missing.database ? ['database'] : []), ...(missing.role ? ['database role'] : []),
    ...(missing.credential ? ['database password'] : [])];
  return `The kept data for ${appId} is incomplete. Already missing: ${lost.join(', ')}. `
    + 'Market cannot reuse it. Make a whole-box backup for manual recovery or restore an earlier backup on a clean box.';
}
