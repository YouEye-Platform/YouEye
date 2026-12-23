/**
 * YouEye ID asking about a person's timeline key for their AI agents (docs/youeye-id.md, "Timeline entries for agents").
 * The dashboard answers and keeps nothing (a right PIN also brings the person's timeline index up to date, encrypted
 * with the key that PIN makes: lib/db/queries/timeline-index.ts).
 *
 * POST /api/agent-timeline/wrap   {identity, pin, keys: [{id, publicKey}]} — checks the person's timeline PIN, and wraps
 *                                  the key it makes to each of the agent's seal keys: {status: "ok", wraps, epoch}, or
 *                                  {status: "wrong-pin" | "no-pin" | "wait"} (too many wrong PINs: a few minutes)
 * POST /api/agent-timeline/status {identity} — {pinSet, epoch}: the epoch changes with every new PIN
 *
 * Auth: a request YouEye ID signed for this body and this action (lib/agents/timeline-request.ts); `identity` is the
 * person it names. The body is read to 16 KiB at most, before the signature is checked.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyTimelineRequest } from "@/lib/agents/timeline-request";
import { prepareAgentReads } from "@/lib/agents/timeline-read";
import { findUserByIdentityId } from "@/lib/db/queries/users";
import { timelineKeyForPIN, timelinePinSalt } from "@/lib/crypto/pin-session";
import { exportKey } from "@/lib/crypto/encryption";
import {
  isSealPublicKey, sealKeyId, timelinePinEpoch, timelineWrapContext, wrapToSealKey,
} from "../../../../../../shared/agent-timeline-seal";
import { isUuid } from "../../../../../../shared/admission";

export const dynamic = "force-dynamic";

const MAX_BODY = 16 * 1024;
const MAX_KEYS = 20;
/** Wrong PINs one person may type here in WRONG_WINDOW_MS before the next waits. */
const WRONG_LIMIT = 5;
const WRONG_WINDOW_MS = 10 * 60_000;

const wrongKey = Symbol.for("youeye.ui.agent-timeline-wrong-pins");
const wrongHolder = globalThis as typeof globalThis & { [wrongKey]?: Map<string, { at: number }[]> };

/**
 * A PIN attempt for `identity`, counted before the PIN is checked (so attempts sent at once cannot all pass the count):
 * null when WRONG_LIMIT attempts already sit in the window. `release` takes it back when the PIN was right.
 */
function attempt(identity: string): { release: () => void } | null {
  const all = (wrongHolder[wrongKey] ??= new Map<string, { at: number }[]>());
  const now = Date.now();
  const recent = (all.get(identity) ?? []).filter((tried) => now - tried.at < WRONG_WINDOW_MS);
  if (recent.length >= WRONG_LIMIT) {
    all.set(identity, recent);
    return null;
  }
  const mine = { at: now };
  recent.push(mine);
  all.set(identity, recent);
  return {
    release: () => {
      const left = (all.get(identity) ?? []).filter((tried) => tried !== mine && Date.now() - tried.at < WRONG_WINDOW_MS);
      if (left.length) all.set(identity, left); else all.delete(identity);
    },
  };
}

/** The body, read to at most MAX_BODY bytes (a longer one is refused before it is all read); null when longer. */
async function boundedText(request: NextRequest): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

function answer(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function wrap(identity: string, body: Record<string, unknown>) {
  const keys = body.keys;
  if (typeof body.pin !== "string" || body.pin.length > 1024 || !Array.isArray(keys) || keys.length === 0 || keys.length > MAX_KEYS) {
    return answer({ error: "A PIN and the seal keys" }, 400);
  }
  const seals: { id: string; publicKey: string }[] = [];
  for (const key of keys) {
    const { id, publicKey } = (key ?? {}) as Record<string, unknown>;
    if (!isSealPublicKey(publicKey) || id !== sealKeyId(publicKey)) return answer({ error: "Not a seal key" }, 400);
    seals.push({ id, publicKey });
  }
  const tried = attempt(identity);
  if (!tried) return answer({ status: "wait" });
  let unlocked: Awaited<ReturnType<typeof timelineKeyForPIN>>;
  let user: Awaited<ReturnType<typeof findUserByIdentityId>>;
  try {
    user = await findUserByIdentityId(identity);
    unlocked = user ? await timelineKeyForPIN(user.id, body.pin) : { status: "no-pin" };
  } catch (error) {
    tried.release();
    throw error;
  }
  // Only a wrong PIN stays counted.
  if (unlocked.status !== "wrong-pin") tried.release();
  if (!user || unlocked.status !== "ok") return answer({ status: unlocked.status });
  // Not waited for: the agent's first read then opens only what it answers.
  void prepareAgentReads(user.id, unlocked.key);
  const raw = await exportKey(unlocked.key);
  try {
    const wraps: Record<string, string> = {};
    for (const seal of seals) wraps[seal.id] = wrapToSealKey(seal.publicKey, raw, timelineWrapContext(identity, seal.id));
    return answer({ status: "ok", wraps, epoch: timelinePinEpoch(unlocked.salt) });
  } finally {
    raw.fill(0);
  }
}

async function status(identity: string) {
  const user = await findUserByIdentityId(identity);
  const salt = user ? await timelinePinSalt(user.id) : null;
  return answer({ pinSet: salt !== null, epoch: salt === null ? null : timelinePinEpoch(salt) });
}

export async function POST(request: NextRequest, context: { params: Promise<{ action: string }> }) {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY) return answer({ error: "Too large" }, 413);
  const raw = await boundedText(request);
  if (raw === null) return answer({ error: "Too large" }, 413);
  const { action } = await context.params;
  const subject = await verifyTimelineRequest(request.headers.get("authorization"), raw, action);
  if (!subject) return answer({ error: "Unauthorized" }, 401);
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return answer({ error: "Not JSON" }, 400);
  }
  if (!isUuid(subject) || body.identity !== subject) return answer({ error: "The request names another person" }, 400);
  try {
    if (action === "wrap") return await wrap(subject, body);
    if (action === "status") return await status(subject);
    return answer({ error: "Not found" }, 404);
  } catch (error) {
    console.error("[agent-timeline] failed:", error instanceof Error ? error.message : error);
    return answer({ error: "The dashboard could not answer" }, 500);
  }
}
