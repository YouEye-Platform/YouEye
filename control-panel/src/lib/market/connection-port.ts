/**
 * The port a connection reaches an app on.
 *
 * An app with a web page (`port`) is reached there, as always. An app without one (only `ports:`, e.g. an MQTT
 * broker) is reached on the port of what it provides: the `provides:` entry of a type the consumer wants, else its
 * first `provides:` entry with a port, else the first TCP port its main container serves (`ports:`). The manifest
 * refuses `provides:` without a port on an app with no web page, so a provider always has one.
 */

import type { ProvidesSpec } from './types';

export interface ConnectionPortSource {
  /** The primary container's web page port (manifest `port`). */
  port?: number;
  provides?: readonly ProvidesSpec[];
  /** The primary container's own `ports:`, by container port. */
  ports?: readonly { containerPort: number; protocol: 'tcp' | 'udp' | 'both' }[];
}

/** Undefined: the app has no port a connection could use. `types`: the capability types the consumer wants. */
export function connectionPort(app: ConnectionPortSource, types: readonly string[] = []): number | undefined {
  if (app.port) return app.port;
  const provides = (app.provides ?? []).filter((entry) => entry.port);
  const wanted = provides.find((entry) => types.includes(entry.type)) ?? provides[0];
  if (wanted?.port) return wanted.port;
  return app.ports?.find((entry) => entry.protocol !== 'udp')?.containerPort;
}
