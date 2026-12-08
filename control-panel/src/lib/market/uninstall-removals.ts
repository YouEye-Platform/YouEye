/** What the uninstall dialog lists under "Will be removed", in order: only what this uninstall touches. */
export type UninstallRemoval = 'services' | 'link' | 'signIn' | 'homeName' | 'database' | 'files';

export function uninstallRemovals(app: { supportsSSO?: boolean }, mode: 'keep' | 'delete'): UninstallRemoval[] {
  return [
    'services',
    'link',
    ...(app.supportsSSO ? ['signIn' as const] : []),
    'homeName',
    ...(mode === 'delete' ? ['database' as const, 'files' as const] : []),
  ];
}
