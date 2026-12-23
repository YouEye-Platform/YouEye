/**
 * POST /api/market/add/preview?market=<address>  or  ?app=<manifest URL>   (no body)
 *
 * What an "Add to YouEye" link would add, for the page that asks the owner (`/market/add`). Admin session with the
 * CSRF token, or the CLI token (which needs no CSRF token): it makes the box fetch an address the link chose, so a
 * page an admin merely visits must not be able to start it (a GET, or a POST without the token). At most
 * `MAX_RUNNING_PREVIEWS` run at once in this process; more answer 429. It reads the market (its market.json and
 * index, both checked against their hashes) or the app (its manifest and setup files) with the Market's fetchers
 * (HTTPS, public addresses only, no redirects, size limits) and writes NOTHING: no source, no store, no Added app.
 * Adding is the existing guarded calls (`POST /api/market/source`, `POST /api/market/validate-url`). A link never
 * reaches the owner's home network: no parameter or body here allows a private address (an address the owner typed
 * on Market → Sources is previewed by `POST /api/market/source/preview`).
 *
 * Answers (what a market or app says about itself is its own words, plain text):
 * - market: { kind: 'market', address, name, publisher, homepage? (only an https address), apps (its apps, the count
 *   `youeye market list` shows), apps_with_setup, native (how many of them are native apps: they join the dashboard),
 *   already_added: <source id> | null }
 * - app: { kind: 'app', url, host, id, name, version, images: [...], setups: [file names], inputs: [the values it asks for
 *   at install: name, label, secret, required], sign_in: [the sign-in the owner may choose at install: id, label, the
 *   default user name, what may be chosen; never a value], already_added: <source id> | null }
 * - a bad link: 400 { error }; a market or app that cannot be read: 502 { error, details? }.
 */
import { NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { getDirectMarketApp, directSourceIdFor } from '@/lib/market/direct-apps';
import { fetchUrlApp } from '@/lib/market/url-app';
import { homeNetworkRefusal } from '@/lib/market/home-network';
import { usbSlots } from '@/lib/market/usb-devices';
import { declaredPorts } from '@/lib/market/app-ports';
import { signInPrompt } from '@/lib/market/app-format/sign-in';
import { addLinkParameter, type AddLinkParameter } from '../link-parameter';
import { marketPreviewAnswer, previewFailure as failure } from '../market-preview-answer';

export const dynamic = 'force-dynamic';

/** Previews that may fetch at the same time in this process. */
const MAX_RUNNING_PREVIEWS = 2;
let runningPreviews = 0;

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  const parameter = addLinkParameter(new URL(request.url).searchParams);
  if ('error' in parameter) return NextResponse.json({ error: parameter.error }, { status: 400 });

  if (runningPreviews >= MAX_RUNNING_PREVIEWS) {
    return NextResponse.json({ error: 'Other previews are still being read. Try again in a moment.' }, { status: 429 });
  }
  runningPreviews++;
  try {
    return await previewOf(parameter);
  } finally {
    runningPreviews--;
  }
}

async function previewOf(parameter: AddLinkParameter): Promise<Response> {
  // Public addresses only (the default scope), whatever the link or request says.
  if (parameter.kind === 'market') return marketPreviewAnswer(parameter.address);

  let manifest: Awaited<ReturnType<typeof fetchUrlApp>>;
  try { manifest = await fetchUrlApp(parameter.url); }
  catch (error) { return failure(error); }
  const sourceId = directSourceIdFor(parameter.url);
  const existing = await getDirectMarketApp(sourceId, manifest.metadata.id);
  return NextResponse.json({
    kind: 'app',
    url: parameter.url,
    host: new URL(parameter.url).host,
    id: manifest.metadata.id,
    name: manifest.metadata.name,
    version: manifest.version ?? null,
    // Every image it may run: a sidecar's image for a GPU too (`gpu.images`), run on a box with that GPU.
    images: manifest.containers.filter((container) => container.type === 'oci').flatMap((container) => [
      container.image,
      ...Object.values(container.gpu?.images ?? {}).filter((image): image is string => typeof image === 'string'),
    ]),
    setups: manifest.setups.map((setup) => setup.name),
    // What it asks of the box: to join the home network (refused for an app only the YouEye sign-in
    // protects) and the USB devices it takes; the owner chooses both when installing.
    home_network: manifest.lan ? { reason: manifest.lan.reason, refused: Boolean(homeNetworkRefusal(manifest, sourceId)) } : null,
    usb: usbSlots(manifest).map((slot) => ({ name: slot.name, label: slot.label, kind: slot.kind })),
    // The values the app will ask for at install (`inputs:`).
    inputs: (manifest.inputs ?? []).map((input) => ({ name: input.name, label: input.label, secret: input.secret, required: input.required })),
    // The sign-in the owner may choose at install (`credentials[].choose`): label, default user name, rules; no value.
    sign_in: (manifest.credentials ?? []).map(signInPrompt).filter((prompt) => prompt !== null),
    // The ports it opens on the box's address (devices in the home connect to them with the app's own login).
    ports: declaredPorts(manifest).map((port) => ({ name: port.name, protocol: port.protocol, host: port.host, description: port.description ?? null })),
    no_web_page: manifest.noWebAddress === true,
    already_added: existing ? sourceId : null,
  });
}
