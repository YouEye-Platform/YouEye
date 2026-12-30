/**
 * An app sends a message (`/api/apps/v1/notify/…`, docs/app-notifications.md): who sends it, whether it may, who gets
 * it. The answer never says who that was, or whether anyone did. The database and the leases are given (`deps.ts`).
 */
import { createHash } from "node:crypto";
import type { AdmissionProjection } from "../../../../shared/admission";
import type { AppNotifyPerson, NotifyDirectoryPerson, WaitingNotice } from "../../../../shared/app-notify";
import type { AppNotice, NotifySender } from "@/lib/db/queries/app-notify";
import { notificationGroup, YOUEYE_GROUP } from "@/lib/notifications/surface";
import { admittedPeople, recipients } from "./recipients";
import { answer, ownAddresses, readCall, readMessage, refusal, UnreadableMessage, type NotifyMessage } from "./shapes";
import { NOTIFY_LIMITS, ownLink, plainMessage, plainTitle } from "./text";

export interface ReceiveDeps {
  forwarded(headers: Headers): boolean;
  sender(tokenHash: string): Promise<NotifySender | null>;
  /** The app's current lease; null: none. */
  admission(appId: string): Pick<AdmissionProjection, "policy" | "principals"> | null;
  directory(): Promise<NotifyDirectoryPerson[] | null>;
  accounts(appId: string): Promise<Array<Pick<AppNotifyPerson, "id" | "account">>>;
  app(appId: string): Promise<{ name: string; origin: string | null } | null>;
  limit(appId: string): { allowed: boolean; resetMs: number };
  hold(appId: string, notice: Omit<WaitingNotice, "id" | "createdAt">): Promise<void>;
  store(appId: string, people: string[], notice: AppNotice): Promise<unknown>;
  now(): Date;
}

const TOKEN = /^yen[ap]_[A-Za-z0-9_-]{43}$/;
const RETRY_SECONDS = "20";
/** Addresses one message may be sent on to (Apprise's `urls`). */
const MOST_ADDRESSES = 50;
const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

/** The body, or null once it is over the limit (the rest is not read). */
export async function readLimited(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > limit) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    body.set(part, at);
    at += part.byteLength;
  }
  return body;
}

export async function receiveNotice(request: Request, path: readonly string[], deps: ReceiveDeps): Promise<Response> {
  // Apps reach the dashboard on their own network; the box's address never leads here.
  if (deps.forwarded(request.headers)) return refusal(null, 404, "Not found");
  const query = new URL(request.url).searchParams;
  const call = readCall(request.method, path, query, request.headers);
  if (!call) return refusal(null, 404, "Not found");
  const refuse = (status: number, message: string, headers?: Record<string, string>) => refusal(call.protocol, status, message, headers);

  // A look whether the server is there says nothing about anyone; with a token it also tells whether that is right.
  if (call.kind === "check" && !call.token) return answer(call, null, deps.now());
  const sender = call.token && TOKEN.test(call.token) ? await deps.sender(hashOf(call.token)) : null;
  if (!sender || notificationGroup(sender.appId) === YOUEYE_GROUP) return refuse(401, "The token is not valid");
  if (!sender.enabled) return refuse(403, "Notifications from this app are turned off in YouEye");
  if (call.kind === "check") return answer(call, null, deps.now());

  const limit = deps.limit(sender.appId);
  if (!limit.allowed) return refuse(429, "Too many messages", { "Retry-After": String(Math.max(1, Math.ceil(limit.resetMs / 1000))) });
  const body = await readLimited(request, NOTIFY_LIMITS.body);
  if (!body) return refuse(413, "The message is too large");
  let message;
  try {
    message = await readMessage(call, query, request.headers, body);
  } catch (error) {
    if (error instanceof UnreadableMessage) return refuse(400, error.message);
    throw error;
  }

  const admission = deps.admission(sender.appId);
  // A policy that is being set up admits nobody: the message would reach no one, so the app keeps it for later.
  if (!admission || admission.policy.state !== "ready") return refuse(503, "YouEye is still starting", { "Retry-After": RETRY_SECONDS });
  const app = await deps.app(sender.appId);
  const title = plainTitle(message.title);
  // Apps without a field for it write the link as the last line (Immich's album): it opens from the message then.
  const last = /(?:^|\n)[ \t]*(https?:\/\/\S+)\s*$/.exec(message.message);
  const lastLink = message.link ? null : ownLink(last?.[1] ?? null, app?.origin ?? null);
  const text = plainMessage(lastLink ? message.message.slice(0, last!.index) : message.message);
  const notice = {
    title: title || app?.name || sender.appId, message: text || null,
    link: lastLink ?? ownLink(message.link, app?.origin ?? null),
  };
  const sent = { title: notice.title, message: text };
  // Whom it is for: as the token and the message say, or (Apprise) as each address says that the app hands over with it.
  type Target = { person: string | null } & Pick<NotifyMessage, "to" | "toId" | "adminsOnly">;
  let targets: Target[] = [{ person: sender.person, to: message.to, toId: message.toId, adminsOnly: message.adminsOnly }];
  let elsewhere = false;
  if (message.urls.length && !sender.person) {
    const { own, foreign } = ownAddresses(message.urls.slice(0, MOST_ADDRESSES));
    elsewhere = foreign > 0 || message.urls.length > MOST_ADDRESSES;
    const senders = new Map<string, NotifySender | null>();
    for (const { token } of own) if (!senders.has(token)) senders.set(token, await deps.sender(hashOf(token)));
    // An address of another app opens nothing here.
    targets = own.flatMap(({ token, ...whom }) => {
      const of = senders.get(token);
      return of && of.enabled && of.appId === sender.appId ? [{ ...whom, person: of.person }] : [];
    });
    // Never the app's whole audience instead: the message was for whoever those addresses belong to.
    if (!targets.length) return refuse(424, "None of these addresses belongs to this app in YouEye. Messages are not sent on to other services.");
  } else if (message.item && sender.items && sender.audience === "everyone" && !sender.person && !message.to && !message.toId && !message.adminsOnly) {
    // For everyone, but only those the app shows the item to. A named person or the admins get it as any other message.
    await deps.hold(sender.appId, { item: message.item, group: message.group, ...notice });
    return answer(call, sent, deps.now());
  }
  const admitted = admittedPeople(admission);
  if (targets.every((target) => target.person && !admitted.includes(target.person))) return refuse(403, "This person may not open the app");
  const named = targets.filter((target) => !target.person && Boolean(target.to || target.toId || target.adminsOnly || sender.audience === "admins"));
  const facts = {
    admission, audience: sender.audience,
    directory: named.length ? await deps.directory() : null,
    accounts: named.some((target) => target.toId) ? await deps.accounts(sender.appId) : [],
  };
  const people = new Set<string>();
  for (const target of targets) {
    const who = recipients(target.person ? { person: target.person } : "app", target, facts);
    if ("missing" in who) return refuse(503, "YouEye is still starting", { "Retry-After": RETRY_SECONDS });
    for (const person of who.people) people.add(person);
  }
  await deps.store(sender.appId, [...people], { ...notice, level: message.level });
  if (elsewhere) return refuse(424, "Sent to the addresses of YouEye. Messages are not sent on to other services.");
  return answer(call, sent, deps.now());
}
