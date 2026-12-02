/**
 * The Control Panel's log lines.
 *
 * - Levels a journal reader can filter on: under systemd (JOURNAL_STREAM set) every line of console.error starts with
 *   "<3>", console.warn with "<4>", console.debug with "<7>"; journald reads that as the line's priority, so
 *   `journalctl -p warning` and the diagnostics report see the Control Panel's warnings. Without it every line was
 *   info.
 * - Error objects are cut to their name, message and code (no stacks, no response bodies they carry); a line is cut
 *   at 2 KB.
 * - who() and addr() name a person or a client without their username or address: a salted hash that is stable for
 *   the life of the process (so one person's lines can be followed) and different after a restart.
 * - apiFailure() answers an API error with a request id and logs the cause under that id.
 */
import { createHash, randomBytes } from "crypto";
import { isIP } from "net";
import { format } from "util";
import { NextResponse } from "next/server";

const salt = randomBytes(16);
const MAX_LINE = 2048;

function shortHash(kind: string, value: string): string {
  return createHash("sha256").update(salt).update(kind).update("\0").update(value).digest("hex").slice(0, 8);
}

/** A person in a log line: "user:1a2b3c4d" (or "nobody"). */
export function who(username: string | null | undefined): string {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  return name ? `user:${shortHash("user", name)}` : "nobody";
}

function ipv4Class(ip: string): string {
  const [a, b] = ip.split(".").map(Number);
  if (a === 127) return "loopback";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
  if (a === 169 && b === 254) return "link-local";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  return "public";
}

/** A client address in a log line: its class and a hash ("private:1a2b3c4d"), never the address. */
export function addr(ip: string | null | undefined): string {
  let value = typeof ip === "string" ? ip.trim() : "";
  if (value.startsWith("::ffff:") && isIP(value.slice(7)) === 4) value = value.slice(7);
  const kind = isIP(value);
  if (!kind) return "an unknown address";
  let cls: string;
  if (kind === 4) cls = ipv4Class(value);
  else {
    const v = value.toLowerCase();
    cls = v === "::1" ? "loopback" : v.startsWith("fe80:") ? "link-local" : /^f[cd]/.test(v) ? "private" : "public";
  }
  return cls === "loopback" ? "loopback" : `${cls}:${shortHash("ip", value)}`;
}

/** A URL without its credentials, query or fragment (a market source's address, say). */
export function safeUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "(not a URL)";
  }
}

/** An error as one short line: "TypeError: fetch failed (ECONNREFUSED)". Bodies, stacks and causes' bodies go. */
export function errorText(error: unknown, max = 300): string {
  let text: string;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const cause = (error as { cause?: unknown }).cause;
    const causeCode = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
    const codes = [code, causeCode].filter((c) => typeof c === "string" || typeof c === "number");
    text = `${error.name}: ${error.message.split("\n")[0]}${codes.length ? ` (${codes.join(", ")})` : ""}`;
  } else if (typeof error === "string") {
    text = error.split("\n")[0];
  } else if (error && typeof error === "object") {
    const o = error as { message?: unknown; code?: unknown; error?: unknown };
    const message = typeof o.message === "string" ? o.message : typeof o.error === "string" ? o.error : "an error object";
    text = `${message.split("\n")[0]}${o.code !== undefined ? ` (${String(o.code)})` : ""}`;
  } else {
    text = String(error);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** An upstream body cut to its first line and 200 characters. */
export function bodyExcerpt(body: string | null | undefined): string {
  const first = (body ?? "").trim().split("\n")[0] ?? "";
  return first.length > 200 ? `${first.slice(0, 200)}…` : first;
}

export function newRequestId(): string {
  return randomBytes(6).toString("hex");
}

type Level = "debug" | "info" | "warn" | "error";
const PRIORITY: Record<Level, string> = { error: "<3>", warn: "<4>", info: "<6>", debug: "<7>" };

/** The text one console call writes: args formatted, errors cut, each line prefixed with the journal priority. */
export function formatLine(level: Level, args: unknown[], underJournal: boolean): string {
  const text = format(...args.map((a) => (a instanceof Error ? errorText(a) : a)));
  const cut = text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)} […${text.length - MAX_LINE} characters cut]` : text;
  if (!underJournal || level === "info") return cut;
  return cut.split("\n").map((line) => PRIORITY[level] + line).join("\n");
}

let installed = false;

/** Give console.* journal levels and cut errors (instrumentation.ts calls it first, in the Node runtime). */
export function installConsoleLevels(): void {
  if (installed) return;
  installed = true;
  const underJournal = Boolean(process.env.JOURNAL_STREAM);
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const wrap = (level: Level, write: (...a: unknown[]) => void) => (...args: unknown[]) => write(formatLine(level, args, underJournal));
  console.error = wrap("error", original.error);
  console.warn = wrap("warn", original.warn);
  console.debug = wrap("debug", original.debug);
  console.log = wrap("info", original.log);
  console.info = wrap("info", original.info);
}

/**
 * The answer to a failed API request: logs "[scope] message: cause rid=<id>" as an error and answers
 * {error: message, request_id} with status, so what a person sees can be found in the log.
 */
export function apiFailure(scope: string, message: string, error: unknown, status = 500): NextResponse {
  const id = newRequestId();
  console.error(`[${scope}] ${message}: ${errorText(error)} rid=${id}`);
  return NextResponse.json({ error: message, request_id: id }, { status, headers: { "X-Request-Id": id } });
}
