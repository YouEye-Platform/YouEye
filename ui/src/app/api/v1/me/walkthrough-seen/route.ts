import { type NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { markWalkthroughSeen } from "@/lib/db/queries/users";
import { isSameOriginRequest } from "../../../../../../../shared/same-origin";

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const first = await markWalkthroughSeen(session.userId);
  return NextResponse.json({ first });
}
