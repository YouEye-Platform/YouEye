import { spineClient } from './client';

export async function waitForSpineReady(
  options: { timeoutMs?: number; retryMs?: number; probeTimeoutMs?: number } = {},
  probe: (timeout: number) => Promise<unknown> = timeout => spineClient.health(timeout),
): Promise<string | null> {
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  let reason = 'UNAVAILABLE';
  while (Date.now() < deadline) {
    const timeout = Math.min(options.probeTimeoutMs ?? 5_000, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([probe(timeout), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ETIMEDOUT')), timeout);
      })]);
      return null;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : '';
      reason = `${code} ${error instanceof Error ? error.message : ''}`
        .match(/\b(ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EACCES|EPIPE)\b/)?.[0] ?? 'UNAVAILABLE';
    } finally {
      clearTimeout(timer);
    }
    const delay = Math.min(options.retryMs ?? 2_000, deadline - Date.now());
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  }
  return reason;
}
