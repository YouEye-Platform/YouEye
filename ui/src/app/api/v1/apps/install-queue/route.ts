/**
 * The home's "Your apps" row (docs/home.md).
 *
 * POST — the Control Panel's snapshot of the installs in its app queue (bridge token): kept in memory, an older one
 *        of the same Control Panel run (a lower revision) ignored.
 * GET  — the last snapshot for an admin's home; members get 403 (the row is an admin's). `?boot=&revision=` of the
 *        snapshot the home already has: `{unchanged: true}` when it is still the last, without the app pictures.
 */
import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getBridgeToken } from "@/lib/admin/bridge-client";
import { authorizeCredentialBridge } from "@/lib/auth/app-credential-readiness";
import {
  currentInstallQueue, isNewerInstallQueue, parseInstallQueueSnapshot, type InstallQueueSnapshot,
} from "@/lib/apps/install-queue";

// One copy for the whole server, whichever bundle of this route answers.
const KEPT = Symbol.for("youeye.ui.install-queue");
function kept(): { snapshot: InstallQueueSnapshot | null } {
  const holder = globalThis as typeof globalThis & { [KEPT]?: { snapshot: InstallQueueSnapshot | null } };
  return holder[KEPT] ??= { snapshot: null };
}

export async function POST(request: Request) {
  if (!authorizeCredentialBridge(request, getBridgeToken())) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "The body is not JSON" }, { status: 400 });
  }
  const snapshot = parseInstallQueueSnapshot(body);
  if (!snapshot) return NextResponse.json({ error: "Not an install queue snapshot" }, { status: 400 });
  const store = kept();
  if (store.snapshot && !isNewerInstallQueue(snapshot, store.snapshot)) {
    return NextResponse.json({ ok: true, kept: false, revision: store.snapshot.revision });
  }
  store.snapshot = snapshot;
  return NextResponse.json({ ok: true, kept: true, revision: snapshot.revision });
}

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: "Only an admin sees the install row" }, { status: 403 });
  const store = kept().snapshot;
  const asked = new URL(request.url).searchParams;
  if (store && asked.get("boot") === store.bootId && asked.get("revision") === String(store.revision)) {
    return NextResponse.json({ unchanged: true, bootId: store.bootId, revision: store.revision }, { headers: NO_STORE });
  }
  const snapshot = currentInstallQueue(store, Date.now());
  return NextResponse.json(snapshot ?? { schema: "youeye.install-queue/1", bootId: "none-yet", revision: 0, blockedBy: null, jobs: [] }, {
    headers: NO_STORE,
  });
}
