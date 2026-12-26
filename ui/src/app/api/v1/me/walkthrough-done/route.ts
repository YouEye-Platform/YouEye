import { type NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { markWalkthroughDone } from "@/lib/db/queries/users";
import { isSameOriginRequest } from "../../../../../../../shared/same-origin";

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await markWalkthroughDone(session.userId);
  return NextResponse.json({ done: true });
}
