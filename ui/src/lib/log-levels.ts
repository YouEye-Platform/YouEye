/**
 * Journal levels for the dashboard's console lines, as the Control Panel does (control-panel/src/lib/log.ts).
 * Under systemd (JOURNAL_STREAM set) each line of console.error starts with "<3>", console.warn with "<4>",
 * console.debug with "<7>", so `journalctl -p warning` and the diagnostics report see them; error objects are cut to
 * their name, message and code, and a line to 2 KB. who() names a person without their username, as the Control
 * Panel's does.
 */
import { createHash, randomBytes } from "crypto";
import { format } from "util";

const salt = randomBytes(16);

/**
 * A person in a log line: "user:1a2b3c4d" (or "nobody"), a salted hash that is stable for the life of the process
 * (so one person's lines can be followed) and different after a restart; never the username.
 */
export function who(username: string | null | undefined): string {
  const name = typeof username === "string" ? username.trim().toLowerCase() : "";
  return name ? `user:${createHash("sha256").update(salt).update("user").update("\0").update(name).digest("hex").slice(0, 8)}` : "nobody";
}

const MAX_LINE = 2048;
type Level = "debug" | "info" | "warn" | "error";
const PRIORITY: Record<Level, string> = { error: "<3>", warn: "<4>", info: "<6>", debug: "<7>" };

function errorText(error: Error): string {
  const code = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  const causeCode = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  const codes = [code, causeCode].filter((c) => typeof c === "string" || typeof c === "number");
  return `${error.name}: ${error.message.split("\n")[0]}${codes.length ? ` (${codes.join(", ")})` : ""}`;
}

export function formatLine(level: Level, args: unknown[], underJournal: boolean): string {
  const text = format(...args.map((a) => (a instanceof Error ? errorText(a) : a)));
  const cut = text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)} […${text.length - MAX_LINE} characters cut]` : text;
  if (!underJournal || level === "info") return cut;
  return cut.split("\n").map((line) => PRIORITY[level] + line).join("\n");
}

let installed = false;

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
