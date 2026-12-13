/**
 * GET /api/v1/home/weather — the weather the Weather wallpaper shows, asked of the person's Weather app
 * (its `current-conditions` inter-app request). Always answers 200 with a status the wallpaper and its
 * gallery tile read (components/backgrounds/weather.ts):
 *   { status: "ok", place, weather_code, is_day, sunrise, sunset, temperature, temperature_unit }
 *   { status: "no-app" }       Weather is not installed, or not this person's
 *   { status: "old-app" }      a Weather from before current-conditions
 *   { status: "no-place" }     no default saved place in Weather
 *   { status: "unavailable" }  Weather did not answer (the wallpaper keeps its last answer)
 */

import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { requestFromAppForHome } from "@/lib/db/queries/inter-app";
import { parseWeatherAnswer, WEATHER_APP_ID } from "@/components/backgrounds/weather";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const headers = { "Cache-Control": "private, no-store" };
  if (!session.identityId) return NextResponse.json({ status: "no-app" }, { headers });

  const answer = await requestFromAppForHome(
    { id: session.userId, identityId: session.identityId },
    WEATHER_APP_ID,
    "current-conditions",
    {},
  );
  if (!answer.success) {
    const status = answer.error.code === "APP_NOT_FOUND" ? "no-app"
      : answer.error.code === "UNKNOWN_REQUEST_TYPE" ? "old-app"
        : "unavailable";
    return NextResponse.json({ status }, { headers });
  }
  const result = (answer.data as { result?: unknown } | null)?.result;
  if (result === null) return NextResponse.json({ status: "no-place" }, { headers });
  return NextResponse.json(parseWeatherAnswer({ ...(result as object), status: "ok" }), { headers });
}
