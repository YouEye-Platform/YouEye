// Run: node --import tsx --test tests/names-client-deadline.spec.ts
// A call to the YouEye Names service ends at its deadline, its body included: a service that sends its headers and
// then stalls the body is cut like one that never answers, so a broker try never holds the platform past it.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';

const testRoot = mkdtempSync(path.join(tmpdir(), 'youeye-names-deadline-'));
process.env.YOUEYE_NAMES_DATA_DIR = path.join(testRoot, 'state');
process.env.YOUEYE_NAMES_URL = 'https://names.test';
process.env.YOUEYE_NAMES_EXPECTED_SERVICE_ID = 'youeye-names-official';
process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = path.join(testRoot, 'app-updates');
process.env.YOUEYE_NAMES_REQUEST_TIMEOUT_MS = '300';
after(() => rmSync(testRoot, { recursive: true, force: true }));

let client: typeof import('../src/lib/youeye-names/client');
before(async () => {
  const { AppUpdateJournalStore } = await import('../src/lib/market/update-journal');
  new AppUpdateJournalStore(process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR!);
  client = await import('../src/lib/youeye-names/client');
});

const serviceInfo = () => Response.json({ ok: true, service: {
  id: 'youeye-names-official', canonicalOrigin: 'https://names.test', managedZone: 'ui.bingo',
  apiVersion: 'v1', environment: 'development',
  capabilities: ['install-signatures', 'lease-lifecycle', 'certificate-lifecycle'],
  certificateTermsVersion: 'accepted-terms', privacyNoticeVersion: 'privacy-v1',
} });

/** Headers at once, then a body that sends one byte and never ends (it errors when the request is aborted, as fetch's does). */
function stalledBody(signal: AbortSignal | null | undefined): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
      signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

async function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test('a body that stalls after the headers ends at the deadline, each try, as a timeout', { timeout: 10_000 }, async () => {
  const tries: number[] = [];
  const started = Date.now();
  const error = await withFetch(async (input, init) => {
    if (String(input).endsWith('/v1/service-info')) return serviceInfo();
    tries.push(Date.now() - started);
    return stalledBody(init?.signal);
  }, () => client.getCertificateTerms().then(() => null, (e: unknown) => e));
  assert.ok(error instanceof client.NamesBrokerError, String(error));
  assert.equal((error as InstanceType<typeof client.NamesBrokerError>).code, 'broker_request_timeout');
  assert.equal(tries.length, 3, 'retried as a timeout');
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
});

test('a whole answer is read as before', async () => {
  const terms = await withFetch(async (input) => {
    if (String(input).endsWith('/v1/service-info')) return serviceInfo();
    return Response.json({ ok: true, requestId: 'req-1', terms: {
      version: 'accepted-terms', certificateTransparencyRequired: true, humanIdentityRequired: false, summary: 'Terms.',
    } });
  }, () => client.getCertificateTerms().catch((e: unknown) => e));
  assert.ok(!(terms instanceof Error), String(terms));
  assert.equal((terms as { version: string }).version, 'accepted-terms');
});

test('a chunked answer past the size limit is not read to its end and is refused as too large', { timeout: 10_000 }, async () => {
  let sent = 0;
  const error = await withFetch(async (input) => {
    if (String(input).endsWith('/v1/service-info')) return serviceInfo();
    // No content-length, and a body that never ends: 64 KiB chunks for as long as they are read.
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent += 65_536; controller.enqueue(new Uint8Array(65_536).fill(32)); },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }, () => client.getCertificateTerms().then(() => null, (e: unknown) => e));
  assert.ok(error instanceof client.NamesBrokerError, String(error));
  assert.equal((error as InstanceType<typeof client.NamesBrokerError>).code, 'broker_response_too_large');
  assert.ok(sent <= 512 * 1024, `read ${sent} bytes`);
});
