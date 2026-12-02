/**
 * Apps people reach with their own programs (a voice client, a smart-home hub, a game) rather than in the browser.
 * The Control Panel puts a `connect` object in the manifest it registers: the ports the app has open now and the box's
 * address. Such an app opens the dashboard's "How to connect" page instead of a web address.
 */

export type ConnectProtocol = "tcp" | "udp" | "both";

export interface AppConnectPort {
  name: string;
  protocol: ConnectProtocol;
  port: number;
  description?: string;
}

export interface AppConnect {
  /** The app has no page for people: it has no web address at all, or its address is only for its programs. */
  noWebPage: boolean;
  /** The https address programs use, for an app whose address answers but has no page (`listing.web_page: false`). */
  webAddress: string | null;
  /** `<subdomain>.<domain>`, when the app has a name on the box. */
  hostname: string | null;
  /** The box's address on the home network. */
  boxAddress: string | null;
  ports: AppConnectPort[];
  /** The app's own words on which program to use and what to type. */
  howToConnect: string | null;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

/** The manifest's connect data, checked; null for an app with a web page and no open ports. */
export function appConnect(manifest: unknown): AppConnect | null {
  if (!manifest || typeof manifest !== "object") return null;
  const m = manifest as Record<string, unknown>;
  const raw = m.connect && typeof m.connect === "object" ? (m.connect as Record<string, unknown>) : null;
  const noWebAddress = m.noWebAddress === true;
  const noWebPage = noWebAddress || m.webPage === false;
  if (!raw && !noWebPage) return null;
  const ports: AppConnectPort[] = (Array.isArray(raw?.ports) ? raw.ports : []).flatMap((item: unknown): AppConnectPort[] => {
    if (!item || typeof item !== "object") return [];
    const p = item as Record<string, unknown>;
    const name = text(p.name, 64);
    const protocol: ConnectProtocol | null = p.protocol === "tcp" || p.protocol === "udp" || p.protocol === "both" ? p.protocol : null;
    const port = typeof p.port === "number" && Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535 ? p.port : null;
    if (!name || !protocol || !port) return [];
    const description = text(p.description, 200);
    return [{ name, protocol, port, ...(description ? { description } : {}) }];
  }).slice(0, 64);
  if (!ports.length && !noWebPage) return null;
  const hostname = text(raw?.hostname, 253);
  const boxAddress = text(raw?.boxAddress, 15);
  const name = hostname && HOSTNAME.test(hostname) ? hostname.toLowerCase() : null;
  return {
    noWebPage,
    webAddress: !noWebAddress && noWebPage && name ? `https://${name}` : null,
    hostname: name,
    boxAddress: boxAddress && IPV4.test(boxAddress) ? boxAddress : null,
    ports: ports.sort((a, b) => a.port - b.port),
    howToConnect: text(m.howToConnect, 2000),
  };
}

/**
 * The address an app tile opens: an app with no web page opens its "How to connect" page on the dashboard
 * (`dashboardOrigin`, e.g. `https://example.test`); any other app keeps its own address.
 */
export function connectPageUrl(appId: string, dashboardOrigin = ""): string {
  return `${dashboardOrigin}/connect/${encodeURIComponent(appId)}`;
}

/** Whether an app tile opens the "How to connect" page instead of the app's own address. */
export function opensConnectPage(manifest: unknown): boolean {
  return appConnect(manifest)?.noWebPage === true;
}
