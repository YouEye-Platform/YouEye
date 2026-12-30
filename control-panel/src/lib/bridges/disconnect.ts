import { getBridge, type Bridge } from './store';
import { rememberDisconnect } from './suggestions';

/**
 * An admin's Disconnect: the pair is remembered as disconnected before `end` takes the connection away, so a cut or a
 * failure in between never leaves the dashboard's own way open. A connection that could not be ended (it is active
 * still) is not remembered.
 */
export async function endConnection<T>(bridge: Pick<Bridge, 'id' | 'from' | 'to'>, end: (bridgeId: string) => Promise<T>): Promise<T> {
  const takeBack = await rememberDisconnect(bridge.from, bridge.to);
  try {
    return await end(bridge.id);
  } catch (error) {
    const still = await getBridge(bridge.id).catch(() => null);
    if (still?.active) {
      await takeBack().catch((failure) => console.error(`[bridges] ${bridge.from} → ${bridge.to} is connected, but noted as disconnected:`, failure));
    }
    throw error;
  }
}
