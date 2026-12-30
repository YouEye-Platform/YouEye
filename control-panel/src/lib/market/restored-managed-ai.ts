import { isUuid } from '../../../../shared/admission';
import type { InstallMetadata } from './types';
import type { PointerManagedInstallation } from '../pointer/managed-apps';

export type RestoredManagedAI = NonNullable<InstallMetadata['aiConnection']>;

/** The authenticated app archive supplies identity, never a new provisioning request. */
export function readRestoredManagedAI(appId: string, value: unknown): RestoredManagedAI | undefined {
  if (value === undefined || value === null) return undefined;
  const saved = value as RestoredManagedAI;
  const prefix = `market:${appId}:`;
  if (typeof saved.externalInstallationId !== 'string' || !saved.externalInstallationId.startsWith(prefix)
    || !isUuid(saved.externalInstallationId.slice(prefix.length)) || !isUuid(saved.ownerUserId)
    || !saved.pointerInstallationId || !saved.pointerInstanceId || !saved.pointerOwnerId || !saved.modelGroupId
    || !saved.keyPreview || saved.credentialSecret !== 'pointer_api_key'
    || !['active', 'disabled', 'needs_attention'].includes(saved.state)) {
    throw new Error('Backup managed AI identity is incomplete or unavailable');
  }
  return saved;
}

/**
 * Whether YouEye AI still has the backup's connection with the key the backup holds, so the restored app can go on with
 * it. Its switch, model group and owner may be others by now: those are today's, and stay. An owner who is away for now
 * (`routing_owner_unavailable`) doesn't end the connection.
 */
export function restoredManagedAILives(appId: string, saved: RestoredManagedAI, live: PointerManagedInstallation): boolean {
  return live.app.id === appId && live.externalInstallationId === saved.externalInstallationId
    && live.pointer.installationId === saved.pointerInstallationId && live.pointer.instanceId === saved.pointerInstanceId
    && isUuid(live.routingOwner?.externalSubject ?? '') && Boolean(live.selectedGroup)
    && ['active', 'disabled'].includes(live.state)
    && live.credential?.revoked === false && live.credential.preview === saved.keyPreview
    && ['acknowledged', 'not_applicable'].includes(live.credential.deliveryState)
    && live.drift.codes.every((code) => code === 'routing_owner_unavailable');
}

/** The restored app's connection: the backup's key, with the group and owner YouEye AI has now, switched `on` or off. */
export function keptManagedAI(saved: RestoredManagedAI, live: PointerManagedInstallation, on: boolean): RestoredManagedAI {
  const { turnedOff: _mark, ...connection } = saved;
  const away = live.routingOwner!.state !== 'active' || live.drift.codes.includes('routing_owner_unavailable');
  return {
    ...connection,
    ownerUserId: live.routingOwner!.externalSubject!,
    pointerOwnerId: live.routingOwner!.id,
    modelGroupId: live.selectedGroup!.id,
    groupName: live.selectedGroup!.name,
    state: away ? 'needs_attention' : on ? 'active' : 'disabled',
    ...(on ? {} : { turnedOff: true }),
  };
}
