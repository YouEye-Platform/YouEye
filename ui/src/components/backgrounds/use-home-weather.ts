"use client";

/**
 * The weather the Weather wallpaper and its gallery tile show. One shared answer for the page: asked
 * when first needed, then every 15 minutes while the page is seen (and at once on coming back after
 * that long). A failed request keeps the last answer for up to 3 hours (weather.ts).
 */

import { useEffect, useSyncExternalStore } from "react";
import {
  INITIAL_WEATHER_STATE,
  WEATHER_POLL_MS,
  nextWeatherState,
  parseWeatherAnswer,
  type WeatherState,
} from "./weather";

let state: WeatherState = INITIAL_WEATHER_STATE;
let askedAt = 0;
let inFlight: Promise<void> | null = null;
let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

const emit = () => {
  for (const fn of listeners) fn();
};

async function ask() {
  if (inFlight) return inFlight;
  askedAt = Date.now();
  inFlight = (async () => {
    let answer;
    try {
      const response = await fetch("/api/v1/home/weather", { cache: "no-store", credentials: "same-origin" });
      answer = parseWeatherAnswer(response.ok ? await response.json() : null);
    } catch {
      answer = parseWeatherAnswer(null);
    }
    state = nextWeatherState(state, answer, Date.now());
    emit();
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

const due = () => Date.now() - askedAt >= WEATHER_POLL_MS;

function onVisibility() {
  if (!document.hidden && due()) void ask();
}

function start() {
  if (due()) void ask();
  timer = setInterval(() => {
    if (!document.hidden && due()) void ask();
  }, 60_000);
  document.addEventListener("visibilitychange", onVisibility);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  document.removeEventListener("visibilitychange", onVisibility);
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
const snapshot = () => state;
const serverSnapshot = () => INITIAL_WEATHER_STATE;

/** The shared weather state; asks Weather only while `needed` (the Weather wallpaper or its tile is shown). */
export function useHomeWeather(needed: boolean): WeatherState {
  useEffect(() => {
    if (!needed) return;
    users += 1;
    if (users === 1) start();
    return () => {
      users -= 1;
      if (users === 0) stop();
    };
  }, [needed]);
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot);
}
