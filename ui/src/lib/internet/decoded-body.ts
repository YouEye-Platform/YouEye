/**
 * The gateway hands apps plain bodies.
 *
 * A Next.js route response never carries `Content-Encoding` (Next drops it, with `Content-Length`, when it sends a
 * route's `Response`), so compressed upstream bytes passed on as they came reach the app as unreadable bytes. The
 * gateway routes (`/api/apps/v1/internet` and a connection with a managed transport under `/api/apps/v1/proxy`) ask
 * upstream for the encodings below, never the app's own `Accept-Encoding`, and decode the answer here as a stream.
 */
import { Duplex, Readable, pipeline } from "node:stream";
import {
  constants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
} from "node:zlib";

/** What the gateway asks upstream for, in place of the app's `Accept-Encoding`. */
export const UPSTREAM_ACCEPT_ENCODING = "gzip, deflate, br";

/**
 * The `Accept-Encoding` for an app's request: none for a `Range` request (a part of an encoded body cannot be decoded
 * from its middle), else the encodings the gateway decodes.
 */
export function upstreamAcceptEncoding(hasRange: boolean): string {
  return hasRange ? "identity" : UPSTREAM_ACCEPT_ENCODING;
}

/** More codings than this on one answer is refused, as undici does. */
const MAX_CODINGS = 5;

const ZLIB_LENIENT = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };

/**
 * `deflate` as sent in practice: zlib-wrapped (RFC 9110) or raw (some servers). Chosen by the first byte, as undici
 * does: a zlib header's low nibble is 8 (CM = deflate). A generator stage, so the inflater's output is pulled only as
 * fast as the app reads it (deflate expands up to about 1000:1).
 */
function inflateEither(): Duplex {
  return Duplex.from(async function* (source: AsyncIterable<Buffer>) {
    const chunks = source[Symbol.asyncIterator]();
    let first = await chunks.next();
    while (!first.done && first.value.length === 0) first = await chunks.next();
    if (first.done) return;
    const inflate = (first.value[0] & 0x0f) === 0x08 ? createInflate(ZLIB_LENIENT) : createInflateRaw(ZLIB_LENIENT);
    const input = Readable.from((async function* () {
      yield first.value;
      for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
    })(), { objectMode: false });
    yield* pipeline(input, inflate, () => undefined) as AsyncIterable<Buffer>;
  });
}

function decoderFor(coding: string): Duplex | null {
  switch (coding) {
    case "gzip":
    case "x-gzip":
      return createGunzip(ZLIB_LENIENT);
    case "deflate":
      return inflateEither();
    case "br":
      return createBrotliDecompress({
        flush: constants.BROTLI_OPERATION_FLUSH,
        finishFlush: constants.BROTLI_OPERATION_FLUSH,
      });
    default:
      return null;
  }
}

/** The codings of a `Content-Encoding` value, in the order they were applied (`identity` left out). */
export function contentCodings(value: string | null): string[] {
  if (!value) return [];
  return value.split(",").map((coding) => coding.trim().toLowerCase()).filter((coding) => coding && coding !== "identity");
}

export interface UpstreamAnswer {
  status: number;
  statusText?: string;
  /** The headers to pass on (hop-by-hop already removed); `Content-Encoding` and `Content-Length` are dropped here. */
  headers: Headers;
  /** The upstream bytes as sent (still content-encoded); null for HEAD and bodiless answers. */
  body: ReadableStream<Uint8Array> | null;
}

/** A view of a decoder's output chunk, without a copy. */
function bytes(chunk: Buffer): Uint8Array {
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

function gatewayError(message: string): Response {
  return Response.json({ error: message }, { status: 502 });
}

/** Statuses that carry no body whatever the headers say. */
const BODILESS_STATUS = new Set([204, 205, 304]);

/**
 * The app's answer: `upstream` with its body decoded (streamed, never buffered whole) and without `Content-Encoding`
 * or `Content-Length`. HEAD, 204, 205 and 304 are passed on without a body and without decoding. A coding the gateway
 * cannot decode, or a body that fails before its first decoded byte, answers 502; a body that fails later ends the
 * answer early (the status has been sent by then). A body cut short or with a broken checksum at its end is passed on
 * as far as it decodes, as browsers and undici do. `signal` (the app's request) stops the upstream when the app
 * hangs up while the gateway waits for the first byte.
 */
export async function decodedUpstreamResponse(upstream: UpstreamAnswer, method: string, signal?: AbortSignal): Promise<Response> {
  const headers = new Headers(upstream.headers);
  const codings = contentCodings(headers.get("content-encoding"));
  headers.delete("content-encoding");
  headers.delete("content-length");
  const init = { status: upstream.status, statusText: upstream.statusText, headers };

  if (method.toUpperCase() === "HEAD" || BODILESS_STATUS.has(upstream.status) || !upstream.body) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response(null, init);
  }
  if (codings.length === 0) return new Response(upstream.body, init);

  const decoders = codings.length > MAX_CODINGS ? [null] : [...codings].reverse().map(decoderFor);
  if (decoders.some((decoder) => decoder === null)) {
    await upstream.body.cancel().catch(() => undefined);
    for (const decoder of decoders) decoder?.destroy();
    return gatewayError(`The internet answer uses a content encoding the gateway cannot decode (${codings.join(", ")})`);
  }

  const source = Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream<Uint8Array>);
  const streams: (Readable | Duplex)[] = [source, ...(decoders as Duplex[])];
  const decoded = pipeline(streams as unknown as [Readable, ...Duplex[]], () => undefined) as unknown as Readable;
  const iterator = decoded[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  const stop = () => {
    for (const stream of streams) stream.destroy();
  };

  let first: IteratorResult<Buffer>;
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted) throw new Error("The app hung up");
    first = await iterator.next();
  } catch {
    stop();
    return gatewayError("The internet answer could not be decoded");
  } finally {
    signal?.removeEventListener("abort", stop);
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(bytes(first.value));
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(bytes(next.value));
      } catch (error) {
        controller.error(error);
        stop();
      }
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, init);
}
