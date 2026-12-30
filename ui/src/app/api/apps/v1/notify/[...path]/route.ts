/**
 * Apps send their notifications here, as to an ntfy server, a Gotify server, a webhook or an Apprise API server
 * (docs/app-notifications.md). Auth: the app's own notification token or a person's token for the app, checked by
 * `receiveNotice`; a request that came through the box's address gets 404. An app's service credential opens nothing here.
 */
import { after } from "next/server";
import { receiveNotice } from "@/lib/notify/receive";
import { receiveDeps } from "@/lib/notify/deps";

export const dynamic = "force-dynamic";

async function handle(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  try {
    return await receiveNotice(request, (await params).path, receiveDeps);
  } catch (error) {
    // The address can hold the token: only the error is logged, never the request.
    after(() => console.error("[notify] A message could not be stored:", error instanceof Error ? error.message : "unknown error"));
    return Response.json({ error: "The message could not be stored" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}

export { handle as GET, handle as POST, handle as PUT };
