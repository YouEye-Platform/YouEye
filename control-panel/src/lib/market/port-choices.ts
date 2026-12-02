/**
 * The install dialog's port rules, apart from the screen (so specs can run them): which app holds a port, what a port
 * needs before Install, and what the request sends.
 */

import { isReservedHostPort } from './app-format/reserved-ports';
import type { BoxOpenPorts } from './app-ports';
import type { MarketApp } from './types';

type Protocol = 'tcp' | 'udp' | 'both';
type DeclaredPort = NonNullable<MarketApp['ports']>[number];
/** The owner's install choice per port: closed, another number (as typed), or the manifest's (absent). */
export type PortChoices = Record<string, 'closed' | string>;

const protocols = (protocol: Protocol): Array<'tcp' | 'udp'> => (protocol === 'both' ? ['tcp', 'udp'] : [protocol]);

/** The app that holds `host` for any of `protocol`'s protocols (never `exceptApp` itself). */
export function holderOf(box: BoxOpenPorts | null, host: number, protocol: Protocol, exceptApp?: string): { appId: string; name: string } | null {
  for (const app of box?.apps ?? []) {
    if (app.appId === exceptApp) continue;
    if (app.ports.some((port) => port.host === host && protocols(port.protocol).some((item) => protocols(protocol).includes(item)))) {
      return { appId: app.appId, name: app.name };
    }
  }
  return null;
}

/** A typed box port: a number an app may use, else null. */
export function typedPort(value: string): number | null {
  const port = Number(value.trim());
  return value.trim() && Number.isInteger(port) && !isReservedHostPort(port) ? port : null;
}

/** What one declared port needs before Install: nothing, another number, or a better number than the one typed. */
export function installPortProblem(app: Pick<MarketApp, 'id'>, port: DeclaredPort, choice: string | undefined, box: BoxOpenPorts | null):
  null | { kind: 'taken'; holder: string } | { kind: 'invalid' } | { kind: 'typed-taken'; holder: string } {
  if (choice === 'closed') return null;
  if (choice !== undefined) {
    const typed = typedPort(choice);
    if (typed === null) return { kind: 'invalid' };
    const holder = holderOf(box, typed, port.protocol, app.id);
    return holder ? { kind: 'typed-taken', holder: holder.name } : null;
  }
  const holder = holderOf(box, port.host, port.protocol, app.id);
  return holder && !port.flexible ? { kind: 'taken', holder: holder.name } : null;
}

/** The install request's `ports` (only what differs from the manifest), or undefined. */
export function installPortChoices(choices: PortChoices): Record<string, number | 'closed'> | undefined {
  const result: Record<string, number | 'closed'> = {};
  for (const [name, choice] of Object.entries(choices)) {
    if (choice === 'closed') result[name] = 'closed';
    else {
      const typed = typedPort(choice);
      if (typed !== null) result[name] = typed;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

/** True when every port is free, closed, flexible or given a free number. */
export function installPortsReady(app: Pick<MarketApp, 'id' | 'ports'>, choices: PortChoices, box: BoxOpenPorts | null): boolean {
  return (app.ports ?? []).every((port) => !installPortProblem(app, port, choices[port.name], box));
}


/** A port a keep-data removal left in the app's kept record (the kept-data answer's `ports`). */
export interface KeptPort { name: string; container: string; protocol: Protocol; host: number; source: 'manifest' | 'owner' }

/**
 * The dialog's choices when the owner takes kept data back: every declared port as the kept record had it (its number,
 * or closed when it was closed then), so what the dialog shows is what the reinstall opens, and a port turned on
 * again is sent with its number.
 */
export function keptPortChoices(app: Pick<MarketApp, 'ports'>, kept: KeptPort[]): PortChoices {
  const choices: PortChoices = {};
  for (const port of app.ports ?? []) {
    const record = kept.find((item) => item.name === port.name && item.container === port.container);
    choices[port.name] = record ? String(record.host) : 'closed';
  }
  return choices;
}

/** The ports the owner added (Ports section) that a reinstall from kept data opens again. */
export function keptOwnerPorts(app: Pick<MarketApp, 'ports'>, kept: KeptPort[]): KeptPort[] {
  const declared = new Set((app.ports ?? []).map((port) => port.name));
  return kept.filter((port) => port.source === 'owner' && !declared.has(port.name));
}
