/**
 * The Weather wallpaper: a Liquid sky in the time of day's colours with the weather outside drawn over
 * it (sun rays or stars, clouds, rain with ripples, snow, storm flashes or fog). What to show comes from
 * `env.weather` (weather.ts maps the Weather app's answer to it, a clear sky when there is none).
 */

import { noise3 as noise } from "./noise";
import { TAU, isNight, smallCanvas, type PainterFactory } from "./painter";
import { paintLiquid, paintRipples, type Ring } from "./painters-new";

export const weatherPainter: PainterFactory = (env) => {
  let small: ReturnType<typeof smallCanvas> = null;
  let drops: { x: number; y: number; v: number; l: number }[] = [];
  let flakes: { x: number; y: number; z: number; p: number }[] = [];
  let stars: { x: number; y: number; r: number; p: number }[] = [];
  const rings: Ring[] = [];
  let flash = 0, nextFlash = 0, nextRing = 0;
  return {
    resize() {
      small = smallCanvas(env);
      const n = env.preview ? 0.3 : 1;
      drops = Array.from({ length: Math.round(320 * n) }, () => ({
        x: Math.random() * env.w, y: Math.random() * env.h, v: 0.7 + Math.random() * 0.6, l: 8 + Math.random() * 14,
      }));
      flakes = Array.from({ length: Math.round(260 * n) }, () => ({
        x: Math.random() * env.w, y: Math.random() * env.h, z: 0.3 + Math.random() * 0.7, p: Math.random() * TAU,
      }));
      stars = Array.from({ length: Math.round(160 * n) }, () => ({
        x: Math.random(), y: Math.random() * 0.75, r: Math.random() * 1.3 + 0.3, p: Math.random() * TAU,
      }));
    },
    frame(t, dt) {
      const { ctx, w, h, c } = env;
      const W = env.weather;
      const night = isNight(env);
      const now = t;
      const grey = W === "clouds" || W === "rain" || W === "storm" || W === "fog";
      paintLiquid(env, t * (grey ? 0.5 : 1), small, grey ? 0.45 : 0.75);
      if (grey) {
        ctx.fillStyle = night || W === "storm" ? "rgba(20,24,34,0.45)" : "rgba(200,206,216,0.35)";
        ctx.fillRect(0, 0, w, h);
      }
      if (W === "clear" && night) {
        for (const s of stars) {
          ctx.fillStyle = `rgba(255,255,255,${0.3 + 0.5 * Math.sin(t * 1.1 + s.p) ** 2})`;
          ctx.fillRect(s.x * w, s.y * h, s.r, s.r);
        }
        ctx.fillStyle = "rgba(240,243,255,0.92)";
        ctx.beginPath();
        ctx.arc(w * 0.78, h * 0.2, Math.min(w, h) * 0.045, 0, TAU);
        ctx.fill();
      }
      if (W === "clear" && !night) {
        const sx = w * 0.8, sy = h * 0.16, far = Math.max(w, h);
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(t * 0.03 * c.speed);
        for (let i = 0; i < 12; i++) {
          ctx.rotate(TAU / 12);
          const g = ctx.createLinearGradient(0, 0, far, 0);
          g.addColorStop(0, `rgba(255,244,214,${0.22 * c.intensity})`);
          g.addColorStop(1, "rgba(255,244,214,0)");
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          ctx.lineTo(far, -40);
          ctx.lineTo(far, 40);
          ctx.fill();
        }
        ctx.restore();
        const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, Math.min(w, h) * 0.12);
        glow.addColorStop(0, "rgba(255,248,225,0.95)");
        glow.addColorStop(1, "rgba(255,248,225,0)");
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, w, h);
      }
      if (W === "clouds" || W === "rain" || W === "storm" || W === "snow") {
        for (let k = 0; k < 4; k++) {
          const base = h * (0.12 + k * 0.08);
          ctx.fillStyle = night || W === "storm"
            ? `rgba(70,78,96,${0.35 - k * 0.05})`
            : `rgba(255,255,255,${0.42 - k * 0.07})`;
          ctx.beginPath();
          ctx.moveTo(0, 0);
          for (let x = 0; x <= w; x += 8) {
            ctx.lineTo(x, base + noise(x * 0.004, k * 2.7, t * 0.04 * c.speed) * 46 + Math.sin(x * 0.01 + t * 0.15 + k) * 14);
          }
          ctx.lineTo(w, 0);
          ctx.closePath();
          ctx.fill();
        }
      }
      if (W === "rain" || W === "storm") {
        const heavy = W === "storm" ? 1.5 : 1;
        ctx.strokeStyle = night || W === "storm" ? "rgba(190,205,230,0.45)" : "rgba(70,90,120,0.35)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const d of drops) {
          d.y += d.v * 900 * dt * heavy;
          d.x -= d.v * 160 * dt * heavy;
          if (d.y > h) {
            d.y = -20;
            d.x = Math.random() * (w + 200);
          }
          ctx.moveTo(d.x, d.y);
          ctx.lineTo(d.x + d.l * 0.18, d.y - d.l);
        }
        ctx.stroke();
        if (now > nextRing) {
          rings.push({ x: Math.random() * w, y: h * (0.72 + Math.random() * 0.28), t0: now, size: 0.35 + Math.random() * 0.3, k: 2, flat: 0.32 });
          nextRing = now + (env.preview ? 0.2 : 0.06) / heavy;
        }
        paintRipples(env, rings, now, 0.6);
      }
      if (W === "storm") {
        if (now > nextFlash) {
          flash = 1;
          nextFlash = now + 4 + Math.random() * 6;
        }
        if (flash > 0) {
          ctx.fillStyle = `rgba(235,240,255,${flash * 0.55})`;
          ctx.fillRect(0, 0, w, h);
          flash -= dt * 3.5;
        }
      }
      if (W === "snow") {
        ctx.fillStyle = "rgba(255,255,255,0.9)";
        for (const f of flakes) {
          f.y += f.z * 40 * dt * c.speed;
          f.x += Math.sin(t * 0.8 + f.p) * 0.3 * f.z * dt * 60;
          if (f.y > h + 4) {
            f.y = -4;
            f.x = Math.random() * w;
          }
          ctx.globalAlpha = 0.4 + 0.6 * f.z;
          ctx.beginPath();
          ctx.arc(f.x, f.y, 0.8 + f.z * 2.2, 0, TAU);
          ctx.fill();
        }
        ctx.globalAlpha = 1;
      }
      if (W === "fog") {
        for (let k = 0; k < 4; k++) {
          const y = h * (0.25 + k * 0.2) + Math.sin(t * 0.1 + k) * 20;
          const g = ctx.createLinearGradient(0, y - 90, 0, y + 90);
          const a = night ? 0.18 : 0.38;
          g.addColorStop(0, "rgba(235,238,242,0)");
          g.addColorStop(0.5, `rgba(235,238,242,${a})`);
          g.addColorStop(1, "rgba(235,238,242,0)");
          ctx.fillStyle = g;
          ctx.fillRect(0, y - 90, w, 180);
        }
      }
    },
  };
};
