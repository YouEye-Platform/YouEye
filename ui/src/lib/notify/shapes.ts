/**
 * The ways an app can send a message (docs/app-notifications.md): as to an ntfy server, a Gotify server, a webhook or
 * an Apprise API server. Reads the address, the token and the message of each, and answers as that server would, so
 * an app needs nothing made for YouEye. Pure: no database, no session.
 */

export type NotifyProtocol = "ntfy" | "gotify" | "webhook" | "apprise";
export type NotifyLevel = "info" | "success" | "warning" | "error";

export interface NotifyCall {
  protocol: NotifyProtocol;
  /** `check`: the app only looks whether the server is there; nothing is stored. */
  kind: "send" | "check";
  token: string | null;
  /** ntfy: the topic of the path. */
  topic?: string;
  /** What a check is answered with. */
  check?: "ok" | "stream" | "version" | "urls";
}

export interface NotifyMessage {
  title: string;
  message: string;
  level: NotifyLevel;
  link: string | null;
  /** The person it is for, by user name or email. */
  to: string | null;
  /** The person it is for, by the app's own id of them. */
  toId: string | null;
  /** Only the admins, whatever the app's setting. */
  adminsOnly: boolean;
  /** The app's item it is about: only people who can open that item get it. */
  item: string | null;
  group: string | null;
  /** Apprise: the addresses the app hands over with the message, for that server to send on to. */
  urls: string[];
}

/** The topic (and name) of a message for no one in particular. */
export const NO_ONE = "youeye";

const header = (headers: Headers, ...names: string[]) => {
  for (const name of names) {
    const value = headers.get(name);
    if (value) return value;
  }
  return null;
};

function credential(headers: Headers, query: URLSearchParams): string | null {
  const authorization = headers.get("authorization") ?? "";
  const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
  if (bearer) return bearer[1];
  const basic = /^Basic\s+([A-Za-z0-9+/=_-]+)$/i.exec(authorization);
  if (basic) {
    const pair = Buffer.from(basic[1], "base64").toString("utf8");
    const at = pair.indexOf(":");
    return at >= 0 && pair.slice(at + 1) ? pair.slice(at + 1) : null;
  }
  return headers.get("x-gotify-key") || query.get("token") || null;
}

/** Which server the path stands for and what is asked of it; null: there is no such address. */
export function readCall(method: string, path: readonly string[], query: URLSearchParams, headers: Headers): NotifyCall | null {
  const [protocol, ...rest] = path;
  const send = method === "POST" || method === "PUT";
  const get = method === "GET" || method === "HEAD";
  const token = credential(headers, query);
  const [first, second, third] = rest;
  if (protocol === "ntfy") {
    if (rest.length === 0 && send) return { protocol, kind: "send", token };
    if (rest.length === 1 && send) return { protocol, kind: "send", token, topic: first };
    if (get && rest.length === 2 && second === "json") return { protocol, kind: "check", token, check: "stream" };
    if (get && ((rest.length === 2 && second === "auth") || (first === "v1" && second === "health" && rest.length === 2))) {
      return { protocol, kind: "check", token, check: "ok" };
    }
    return null;
  }
  if (protocol === "gotify") {
    if (rest.length === 1 && first === "message" && send) return { protocol, kind: "send", token };
    if (rest.length === 1 && first === "version" && get) return { protocol, kind: "check", token, check: "version" };
    return null;
  }
  if (protocol === "webhook") return rest.length === 1 && send ? { protocol, kind: "send", token: first } : null;
  if (protocol === "apprise") {
    // `/notify/<id>` and `/json/urls/<id>` name a saved configuration of that server: there is one here, whatever the id.
    if (second === "notify" && rest.length <= 3 && send) return { protocol, kind: "send", token: first };
    if (second === "status" && rest.length === 2 && get) return { protocol, kind: "check", token: first, check: "ok" };
    if (second === "json" && third === "urls" && rest.length === 4 && get) return { protocol, kind: "check", token: first, check: "urls" };
  }
  return null;
}

/** A header as the app wrote it: an RFC 2047 word (`=?UTF-8?B?…?=`) or UTF-8 bytes read as Latin-1. */
export function headerText(value: string | null): string | null {
  if (!value) return null;
  const words = value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, kind: string, text: string) => (
    kind.toLowerCase() === "b" ? Buffer.from(text, "base64").toString("utf8")
      : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (__, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1").toString("utf8")));
  if (words !== value || !/[\u0080-\u00ff]/.test(value) || /[^\u0000-\u00ff]/.test(value)) return words;
  const utf8 = Buffer.from(value, "latin1").toString("utf8");
  return utf8.includes("\ufffd") ? value : utf8;
}

type Fields = Record<string, unknown>;
const text = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() ? value : null;
  return typeof value === "number" ? String(value) : null;
};
const pick = (fields: Fields, ...names: string[]): string | null => {
  for (const name of names) {
    const value = text(fields[name]);
    if (value !== null) return value;
  }
  return null;
};

export class UnreadableMessage extends Error {}

/** The body's fields: JSON, a form, or (`raw`) plain text. */
async function readBody(body: Uint8Array<ArrayBuffer>, headers: Headers): Promise<{ fields: Fields; raw: string }> {
  const type = (headers.get("content-type") ?? "").toLowerCase();
  const raw = new TextDecoder().decode(body);
  if (/^(?:application\/x-www-form-urlencoded|multipart\/form-data)/.test(type)) {
    const form = await new Response(body, { headers: { "content-type": headers.get("content-type")! } }).formData()
      .catch(() => { throw new UnreadableMessage("The form could not be read"); });
    return { fields: Object.fromEntries([...form].filter((entry): entry is [string, string] => typeof entry[1] === "string")), raw: "" };
  }
  if (/[/+]json\b/.test(type) || (!type.startsWith("text/") && /^\s*\{/.test(raw))) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      // Some apps fill a JSON template without escaping: what they meant still reaches the person as text.
      if (/[/+]json\b/.test(type)) throw new UnreadableMessage("The body is not valid JSON");
      return { fields: {}, raw };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableMessage("The body is not an object");
    return { fields: value as Fields, raw: "" };
  }
  return { fields: {}, raw };
}

const LEVELS: Record<string, NotifyLevel> = {
  info: "info", information: "info", success: "success", ok: "success", warning: "warning", warn: "warning",
  error: "error", failure: "error", failed: "error", critical: "error",
};

function nested(value: unknown, ...path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) current = current && typeof current === "object" ? (current as Fields)[key] : undefined;
  return current;
}

/** The message as the app gave it; the texts are cleaned and the link checked by the caller. */
export async function readMessage(call: NotifyCall, query: URLSearchParams, headers: Headers, body: Uint8Array<ArrayBuffer>): Promise<NotifyMessage> {
  // ntfy takes a message as text at a topic, whatever its type says, and as JSON at the root.
  const plain = call.protocol === "ntfy" && call.topic !== undefined;
  // A body sent as a file (ntfy's attachments) is not shown: the words are in the headers then.
  const file = plain && header(headers, "filename", "x-filename", "file", "x-file", "f") !== null;
  const { fields, raw } = plain ? { fields: {} as Fields, raw: file ? "" : new TextDecoder().decode(body) } : await readBody(body, headers);
  const asked = (...names: string[]) => {
    for (const name of names) if (query.get(name)) return query.get(name);
    return null;
  };
  // Who it is for: the address (the admin wrote it) before the body (the app fills it).
  let to = asked("to") ?? pick(fields, "to");
  // A name that is no text (a list, an object) can't be found: the admins get the message, never everyone.
  const unreadable = !to && ["to", "to_id"].some((name) => fields[name] !== null && typeof fields[name] === "object");
  let title: string | null;
  let message: string | null;
  let link: string | null;
  let level: NotifyLevel = LEVELS[(asked("type", "level") ?? pick(fields, "type", "level") ?? "").toLowerCase()] ?? "info";
  if (call.protocol === "ntfy") {
    title = headerText(header(headers, "title", "x-title", "ti", "t")) ?? asked("title", "t") ?? pick(fields, "title");
    message = raw || headerText(header(headers, "message", "x-message", "m")) || asked("message", "m") || pick(fields, "message");
    link = header(headers, "click", "x-click") ?? asked("click") ?? pick(fields, "click");
    const priority = (header(headers, "priority", "x-priority", "p") ?? asked("priority", "p") ?? pick(fields, "priority") ?? "").toLowerCase();
    if (/^(?:4|5|high|max|urgent)$/.test(priority)) level = "warning";
    const topic = call.topic ?? pick(fields, "topic");
    if (!topic) throw new UnreadableMessage("The message names no topic");
    if (!to && topic.toLowerCase() !== NO_ONE) to = topic;
  } else if (call.protocol === "gotify") {
    title = asked("title") ?? pick(fields, "title");
    message = pick(fields, "message") ?? asked("message") ?? (raw || null);
    link = text(nested(fields.extras, "client::notification", "click", "url"));
    if (Number(pick(fields, "priority") ?? asked("priority")) >= 8) level = "warning";
  } else {
    title = asked("title") ?? pick(fields, "title", "subject");
    message = pick(fields, "message", "body", "text", "content") ?? (raw || null) ?? asked("message", "body");
    link = pick(fields, "link", "url", "click") ?? asked("link");
  }
  if (!title?.trim() && !message?.trim()) throw new UnreadableMessage("The message has no text");
  return {
    title: title ?? "", message: message ?? "", level, link, to: to?.trim() || null,
    toId: (asked("to_id") ?? pick(fields, "to_id"))?.trim() || null,
    adminsOnly: unreadable || (asked("audience") ?? "").toLowerCase() === "admins",
    item: (asked("item") ?? pick(fields, "item"))?.trim().slice(0, 200) || null,
    group: (asked("group") ?? pick(fields, "group"))?.trim().slice(0, 200) || null,
    urls: call.protocol === "apprise" ? addressList(fields.urls) : [],
  };
}

/** The addresses of a message, a list or one text (Apprise takes both). */
function addressList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\s,]+(?=[a-z][a-z0-9+.-]*:\/\/)/i) : [];
  return list.filter((one): one is string => typeof one === "string" && one.trim() !== "").map((one) => one.trim());
}

const OWN_ADDRESS = /\/api\/apps\/v1\/notify\/webhook\/(yen[ap]_[A-Za-z0-9_-]{43})(?:[/?#]|$)/;

/**
 * The webhook addresses of this box among the addresses of a message: the token of each and whom it names. All others
 * (`foreign`) lead elsewhere, and nothing is ever sent there.
 */
export function ownAddresses(urls: readonly string[]): { own: Array<{ token: string } & Pick<NotifyMessage, "to" | "toId" | "adminsOnly">>; foreign: number } {
  const own = urls.flatMap((url) => {
    const token = OWN_ADDRESS.exec(url)?.[1];
    if (!token) return [];
    const query = new URLSearchParams(url.split("#")[0].split("?").slice(1).join("?"));
    return [{ token, to: query.get("to")?.trim() || null, toId: query.get("to_id")?.trim() || null, adminsOnly: (query.get("audience") ?? "").toLowerCase() === "admins" }];
  });
  return { own, foreign: urls.length - own.length };
}

/** The answer of that server to a message it took, or to a look whether it is there. */
export function answer(call: NotifyCall, sent: { title: string; message: string } | null, now: Date): Response {
  const headers = { "Cache-Control": "no-store" };
  const seconds = Math.floor(now.getTime() / 1000);
  if (call.kind === "check") {
    if (call.check === "stream") return new Response("", { headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8" } });
    if (call.check === "version") return Response.json({ version: "2.6.1", commit: "", buildDate: "" }, { headers });
    if (call.check === "urls") return Response.json({ tags: [], urls: [] }, { headers });
    return call.protocol === "ntfy" ? Response.json({ success: true, healthy: true }, { headers })
      : Response.json({ config_lock: true, attach_lock: true, status: { details: ["OK"] } }, { headers });
  }
  if (call.protocol === "ntfy") {
    return Response.json({ id: crypto.randomUUID().replace(/-/g, "").slice(0, 12), time: seconds, expires: seconds + 43200, event: "message",
      topic: call.topic ?? NO_ONE, title: sent?.title ?? "", message: sent?.message ?? "" }, { headers });
  }
  if (call.protocol === "gotify") {
    return Response.json({ id: seconds, appid: 1, title: sent?.title ?? "", message: sent?.message ?? "", priority: 5, date: now.toISOString() }, { headers });
  }
  if (call.protocol === "apprise") return Response.json({ error: null, details: [] }, { headers });
  return Response.json({ ok: true }, { headers });
}

/** A refusal in that server's own shape. */
export function refusal(protocol: NotifyProtocol | null, status: number, message: string, headers: Record<string, string> = {}): Response {
  const body = protocol === "ntfy" ? { code: status * 100 + 1, http: status, error: message }
    : protocol === "gotify" ? { error: message, errorCode: status, errorDescription: message }
      : { error: message };
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
