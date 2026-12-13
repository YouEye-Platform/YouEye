/**
 * What the Weather wallpaper shows, from what the Weather app answered (GET /api/v1/home/weather).
 * Pure, so the fallbacks are tested: without an answer it is a clear sky in the time of day's colours.
 *
 *   ok          the weather at the person's default saved place
 *   no-app      Weather is not installed (or not theirs)
 *   old-app     a Weather from before current-conditions
 *   no-place    no default saved place in Weather
 *   unavailable Weather did not answer; the last answer is kept for up to 3 hours
 *   waiting     nothing asked yet
 */

import type { WeatherKind } from "./painter";

/** The Weather app's id on a box (its `youeye-app.yaml`), as the dashboard's apps table holds it. */
export const WEATHER_APP_ID = "weather";

export const WEATHER_POLL_MS = 15 * 60 * 1000;
export const WEATHER_KEEP_MS = 3 * 60 * 60 * 1000;

export interface WeatherConditions {
  place: string;
  weather_code: number;
  is_day: boolean;
  sunrise: string | null;
  sunset: string | null;
  temperature: number;
  temperature_unit: "celsius" | "fahrenheit";
}

export type HomeWeatherAnswer =
  | ({ status: "ok" } & WeatherConditions)
  | { status: "no-app" | "old-app" | "no-place" | "unavailable" };

export type WeatherStatus = HomeWeatherAnswer["status"] | "waiting";

export interface WeatherState {
  status: WeatherStatus;
  last: WeatherConditions | null;
  lastAt: number | null;
}

export const INITIAL_WEATHER_STATE: WeatherState = { status: "waiting", last: null, lastAt: null };

/** WMO weather interpretation codes (Open-Meteo) to what the wallpaper draws. */
export function weatherKindOf(code: number): WeatherKind {
  if (code === 45 || code === 48) return "fog";
  if (code >= 95 && code <= 99) return "storm";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
  if (code === 2 || code === 3) return "clouds";
  return "clear";
}

/** "2026-12-13T05:40" → 5.67 (the hour at the place); null when it is not such a time. */
export function sunHour(value: string | null | undefined): number | null {
  const m = typeof value === "string" ? /T(\d{2}):(\d{2})/.exec(value) : null;
  if (!m) return null;
  const h = Number(m[1]) + Number(m[2]) / 60;
  return h >= 0 && h < 24 ? h : null;
}

/** A Weather answer as it reaches the client, checked (anything else counts as no answer). */
export function parseWeatherAnswer(raw: unknown): HomeWeatherAnswer {
  if (!raw || typeof raw !== "object") return { status: "unavailable" };
  const r = raw as Record<string, unknown>;
  if (r.status === "no-app" || r.status === "old-app" || r.status === "no-place" || r.status === "unavailable") {
    return { status: r.status };
  }
  if (r.status === "ok" && typeof r.weather_code === "number" && Number.isFinite(r.weather_code)) {
    return {
      status: "ok",
      place: typeof r.place === "string" ? r.place.slice(0, 120) : "",
      weather_code: r.weather_code,
      is_day: r.is_day === true,
      sunrise: typeof r.sunrise === "string" ? r.sunrise : null,
      sunset: typeof r.sunset === "string" ? r.sunset : null,
      temperature: typeof r.temperature === "number" ? r.temperature : NaN,
      temperature_unit: r.temperature_unit === "fahrenheit" ? "fahrenheit" : "celsius",
    };
  }
  return { status: "unavailable" };
}

/** The state after an answer (or a failed request, `unavailable`) at `now`. */
export function nextWeatherState(prev: WeatherState, answer: HomeWeatherAnswer, now: number): WeatherState {
  if (answer.status === "ok") {
    const conditions: WeatherConditions = {
      place: answer.place,
      weather_code: answer.weather_code,
      is_day: answer.is_day,
      sunrise: answer.sunrise,
      sunset: answer.sunset,
      temperature: answer.temperature,
      temperature_unit: answer.temperature_unit,
    };
    return { status: "ok", last: conditions, lastAt: now };
  }
  if (answer.status === "unavailable") {
    const kept = currentWeatherState(prev, now);
    return kept.last ? kept : { status: "unavailable", last: null, lastAt: null };
  }
  return { status: answer.status, last: null, lastAt: null };
}

/** Drops a kept answer once it is older than 3 hours. */
export function currentWeatherState(state: WeatherState, now: number): WeatherState {
  if (state.last && state.lastAt !== null && now - state.lastAt <= WEATHER_KEEP_MS) return state;
  if (state.last) return { status: "unavailable", last: null, lastAt: null };
  return state;
}

export interface WallpaperWeather {
  kind: WeatherKind;
  /** Sunrise and sunset from Weather (local hours), or null for the defaults. */
  sun: { rise: number; set: number } | null;
  status: WeatherStatus;
  place: string | null;
}

/** What the wallpaper draws for a state: the weather, else a clear sky. */
export function wallpaperWeather(state: WeatherState, now: number): WallpaperWeather {
  const s = currentWeatherState(state, now);
  if (!s.last) return { kind: "clear", sun: null, status: s.status, place: null };
  const rise = sunHour(s.last.sunrise);
  const set = sunHour(s.last.sunset);
  return {
    kind: weatherKindOf(s.last.weather_code),
    sun: rise !== null && set !== null ? { rise, set } : null,
    status: "ok",
    place: s.last.place || null,
  };
}

/**
 * The line under the gallery's Weather tile: the weather and its place, or what is missing and what to
 * do (a message key under `wallpaperGallery.weatherLine`, its values, and where its link goes).
 */
export interface WeatherTileLine {
  key: "ok" | "okNoPlace" | "noApp" | "oldApp" | "noPlace" | "unavailable" | "waiting";
  kind: WeatherKind | null;
  place: string | null;
  link: "market" | "weather" | null;
  /** Something is missing: the wallpaper shows a clear sky through the day. */
  warn: boolean;
}

export function weatherTileLine(w: WallpaperWeather): WeatherTileLine {
  switch (w.status) {
    case "ok":
      return { key: w.place ? "ok" : "okNoPlace", kind: w.kind, place: w.place, link: null, warn: false };
    case "no-app":
      return { key: "noApp", kind: null, place: null, link: "market", warn: true };
    case "old-app":
      return { key: "oldApp", kind: null, place: null, link: "market", warn: true };
    case "no-place":
      return { key: "noPlace", kind: null, place: null, link: "weather", warn: true };
    case "unavailable":
      return { key: "unavailable", kind: null, place: null, link: null, warn: true };
    case "waiting":
      return { key: "waiting", kind: null, place: null, link: null, warn: false };
  }
}
