/**
 * The ten live wallpapers added with the wallpaper gallery. Each is drawn from lines and dots in the
 * chosen colours (or the time of day's), follows speed, size and strength, and reacts to the pointer
 * and taps the frame governor passes on. Previews (gallery tiles) draw fewer elements and get no pointer.
 */

import { noise3 as noise } from "./noise";
import {
  TAU,
  fillGround,
  hexRgb,
  isDarkGround,
  pointerIn,
  rgba,
  smallCanvas,
  type PainterEnv,
  type PainterFactory,
} from "./painter";

/** Eases `value` towards `target` the same amount per second at any frame rate (`rate` per 60th). */
const ease = (value: number, target: number, rate: number, dt: number) =>
  value + (target - value) * (1 - Math.pow(1 - rate, dt * 60));

const aurora: PainterFactory = (env) => {
  let stars: { x: number; y: number; r: number; p: number }[] = [];
  return {
    resize() {
      stars = Array.from({ length: env.preview ? 30 : 140 }, () => ({
        x: Math.random(), y: Math.random() * 0.7, r: Math.random() * 1.2 + 0.3, p: Math.random() * TAU,
      }));
    },
    frame(t) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const T = t * c.speed;
      const dark = isDarkGround(env);
      fillGround(env);
      if (dark) {
        for (const s of stars) {
          ctx.fillStyle = `rgba(255,255,255,${0.25 + 0.35 * Math.sin(T * 1.3 + s.p) ** 2})`;
          ctx.fillRect(s.x * w, s.y * h, s.r, s.r);
        }
      }
      ctx.globalCompositeOperation = dark ? "lighter" : "multiply";
      const step = env.preview ? 4 : 3;
      const inside = pointerIn(env) && m.y > 0 && m.y < h;
      for (let k = 0; k < 4; k++) {
        const col = rgb[k % rgb.length];
        const base = h * (0.18 + k * 0.07);
        const len = h * (0.34 + 0.06 * k) * c.scale;
        const g = ctx.createLinearGradient(0, base - h * 0.12, 0, base + len);
        g.addColorStop(0, rgba(col, 0));
        g.addColorStop(0.25, rgba(col, (dark ? 0.55 : 0.32) * c.intensity));
        g.addColorStop(1, rgba(col, 0));
        ctx.fillStyle = g;
        for (let x = 0; x < w; x += step) {
          const n = noise((x * 0.0016) / c.scale, k * 3.1, T * 0.12);
          const dx = x - m.x;
          const push = inside && Math.abs(dx) < 160
            ? (1 - Math.abs(dx) / 160) * 60 * c.reactivity * Math.sign(dx || 1)
            : 0;
          const top = base + n * h * 0.12 + Math.sin(x * 0.004 + T * 0.4 + k) * 18 - Math.abs(push) * 0.6;
          const b = 0.25 + 0.75 * Math.max(0, noise(x * 0.012, k * 7.3, T * 0.35)) ** 0.8;
          ctx.globalAlpha = b;
          ctx.fillRect(x + push * 0.4, top, step + 0.6, len * (0.7 + 0.3 * b));
        }
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    },
  };
};

const contours: PainterFactory = (env) => {
  let cols = 0, rows = 0, cell = 14;
  let field = new Float32Array(0);
  return {
    resize() {
      cell = env.preview ? 7 : 14;
      cols = Math.ceil(env.w / cell) + 1;
      rows = Math.ceil(env.h / cell) + 1;
      field = new Float32Array(cols * rows);
    },
    frame(t) {
      const { ctx, c, rgb, mouse: m } = env;
      const T = t * c.speed * 0.05;
      const s = (0.0026 / c.scale) * (env.preview ? 2 : 1);
      const R = 180 * Math.max(0.05, c.reactivity);
      const hill = pointerIn(env);
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const x = i * cell, y = j * cell;
          let v = noise(x * s, y * s, T) * 0.8 + noise(x * s * 2.2, y * s * 2.2, T * 1.7 + 9) * 0.2;
          if (hill) {
            const dx = x - m.x, dy = y - m.y;
            v += 0.9 * Math.exp(-(dx * dx + dy * dy) / (R * R));
          }
          field[j * cols + i] = v;
        }
      }
      fillGround(env);
      const levels = 14;
      ctx.lineWidth = env.preview ? 0.8 : 1.15;
      for (let L = 0; L < levels; L++) {
        const iso = -0.85 + (L / (levels - 1)) * 1.9;
        ctx.strokeStyle = rgba(rgb[L % rgb.length], (L % 4 === 0 ? 0.75 : 0.42) * c.intensity);
        ctx.beginPath();
        const seg = (ax: number, ay: number, bx: number, by: number) => {
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
        };
        for (let j = 0; j < rows - 1; j++) {
          for (let i = 0; i < cols - 1; i++) {
            const a = field[j * cols + i], b = field[j * cols + i + 1];
            const cc = field[(j + 1) * cols + i + 1], d = field[(j + 1) * cols + i];
            const idx = (a > iso ? 8 : 0) | (b > iso ? 4 : 0) | (cc > iso ? 2 : 0) | (d > iso ? 1 : 0);
            if (idx === 0 || idx === 15) continue;
            const x = i * cell, y = j * cell;
            const tx = x + (cell * (iso - a)) / (b - a), ty = y;
            const rx = x + cell, ry = y + (cell * (iso - b)) / (cc - b);
            const bx = x + (cell * (iso - d)) / (cc - d), by = y + cell;
            const lx = x, ly = y + (cell * (iso - a)) / (d - a);
            switch (idx) {
              case 1: case 14: seg(lx, ly, bx, by); break;
              case 2: case 13: seg(bx, by, rx, ry); break;
              case 3: case 12: seg(lx, ly, rx, ry); break;
              case 4: case 11: seg(tx, ty, rx, ry); break;
              case 5: seg(lx, ly, tx, ty); seg(bx, by, rx, ry); break;
              case 6: case 9: seg(tx, ty, bx, by); break;
              case 7: case 8: seg(lx, ly, tx, ty); break;
              case 10: seg(lx, ly, bx, by); seg(tx, ty, rx, ry); break;
            }
          }
        }
        ctx.stroke();
      }
    },
  };
};

const silk: PainterFactory = (env) => {
  type Thread = { x: number; y: number; life: number; k: number };
  let threads: Thread[] = [];
  const spawn = (p: Thread) => {
    p.x = Math.random() * env.w;
    p.y = Math.random() * env.h;
    p.life = 80 + Math.random() * 220;
    return p;
  };
  return {
    resize() {
      const n = env.preview ? 260 : Math.min(1600, Math.round((env.w * env.h) / 900));
      threads = Array.from({ length: n }, (_, i) => spawn({ x: 0, y: 0, life: 0, k: i % 6 }));
      fillGround(env);
    },
    frame(t, dt) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const T = t * c.speed * 0.04;
      const f = dt * 60;
      fillGround(env, Math.min(1, 0.07 * f));
      ctx.lineWidth = env.preview ? 0.8 : 1;
      const s = 0.0017 / c.scale;
      const R = 170 * c.reactivity;
      for (let k = 0; k < 6; k++) {
        ctx.strokeStyle = rgba(rgb[k % rgb.length], 0.5 * c.intensity);
        ctx.beginPath();
        for (const p of threads) {
          if (p.k !== k) continue;
          let a = noise(p.x * s, p.y * s, T) * TAU * 1.5;
          const dx = p.x - m.x, dy = p.y - m.y, d2 = dx * dx + dy * dy;
          if (d2 < R * R) {
            const fr = 1 - Math.sqrt(d2) / R;
            a = a * (1 - fr) + (Math.atan2(dy, dx) + Math.PI / 2) * fr;
          }
          const v = (env.preview ? 1.1 : 1.5) * c.speed * f;
          const nx = p.x + Math.cos(a) * v, ny = p.y + Math.sin(a) * v;
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(nx, ny);
          p.x = nx;
          p.y = ny;
          p.life -= f;
          if (p.life < 0 || nx < 0 || ny < 0 || nx > w || ny > h) spawn(p);
        }
        ctx.stroke();
      }
    },
  };
};

const constellation: PainterFactory = (env) => {
  let points: { x: number; y: number; vx: number; vy: number; k: number }[] = [];
  return {
    resize() {
      const n = env.preview ? 34 : Math.min(150, Math.round((env.w * env.h) / 10000));
      points = Array.from({ length: n }, (_, i) => ({
        x: Math.random() * env.w, y: Math.random() * env.h,
        vx: (Math.random() - 0.5) * 0.35, vy: (Math.random() - 0.5) * 0.35, k: i % 6,
      }));
    },
    frame(_t, dt) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const D = (env.preview ? 60 : 135) * c.scale;
      const f = dt * 60 * c.speed;
      const reach = 220 * c.reactivity;
      fillGround(env);
      for (const p of points) {
        const dx = m.x - p.x, dy = m.y - p.y, d = Math.hypot(dx, dy);
        if (d < reach && d > 1) {
          p.vx += (dx / d) * 0.012;
          p.vy += (dy / d) * 0.012;
        }
        p.vx *= 0.995;
        p.vy *= 0.995;
        if (Math.hypot(p.vx, p.vy) < 0.12) {
          p.vx += (Math.random() - 0.5) * 0.04;
          p.vy += (Math.random() - 0.5) * 0.04;
        }
        p.x += p.vx * f;
        p.y += p.vy * f;
        if (p.x < -20) p.x = w + 20;
        if (p.x > w + 20) p.x = -20;
        if (p.y < -20) p.y = h + 20;
        if (p.y > h + 20) p.y = -20;
      }
      ctx.lineWidth = 1;
      for (let i = 0; i < points.length; i++) {
        for (let j = i + 1; j < points.length; j++) {
          const a = points[i], b = points[j];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (d < D) {
            ctx.strokeStyle = rgba(rgb[a.k % rgb.length], (1 - d / D) * 0.6 * c.intensity);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
          }
        }
      }
      const pull = 180 * c.reactivity;
      for (const p of points) {
        const col = rgb[p.k % rgb.length];
        const d = Math.hypot(m.x - p.x, m.y - p.y);
        if (d < pull) {
          ctx.strokeStyle = rgba(col, (1 - d / pull) * 0.8);
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(m.x, m.y);
          ctx.stroke();
        }
        ctx.fillStyle = rgba(col, 0.95);
        ctx.beginPath();
        ctx.arc(p.x, p.y, env.preview ? 1.3 : 2, 0, TAU);
        ctx.fill();
      }
    },
  };
};

type Small = NonNullable<ReturnType<typeof smallCanvas>>;

/** Soft colour that melts from one shape into another, drawn small and scaled up (Liquid and Weather). */
export function paintLiquid(env: PainterEnv, t: number, small: Small | null, alpha = 0.85) {
  if (!small) {
    fillGround(env);
    return;
  }
  const { c, rgb, mouse: m } = env;
  const { canvas, ctx: sctx } = small;
  const T = t * c.speed * 0.18;
  const W = canvas.width, H = canvas.height;
  sctx.globalCompositeOperation = "source-over";
  sctx.fillStyle = env.bg;
  sctx.fillRect(0, 0, W, H);
  const follow = pointerIn(env);
  for (let k = 0; k < 5; k++) {
    let x = (0.5 + 0.42 * Math.sin(T * (0.7 + k * 0.13) + k * 1.7)) * W;
    let y = (0.5 + 0.42 * Math.cos(T * (0.5 + k * 0.11) + k * 2.3)) * H;
    if (k === 0 && follow) {
      const pull = 0.4 * Math.min(1, c.reactivity);
      x = x * (1 - pull) + (m.x / env.w) * W * pull;
      y = y * (1 - pull) + (m.y / env.h) * H * pull;
    }
    const r = Math.max(W, H) * (0.55 + 0.15 * Math.sin(T + k)) * c.scale;
    const g = sctx.createRadialGradient(x, y, 0, x, y, Math.max(1, r));
    const col = rgb[k % rgb.length];
    g.addColorStop(0, rgba(col, alpha * c.intensity));
    g.addColorStop(1, rgba(col, 0));
    sctx.fillStyle = g;
    sctx.fillRect(0, 0, W, H);
  }
  env.ctx.imageSmoothingEnabled = true;
  env.ctx.drawImage(canvas as CanvasImageSource, 0, 0, env.w, env.h);
}

const liquid: PainterFactory = (env) => {
  let small: Small | null = null;
  return {
    resize() { small = smallCanvas(env); },
    frame(t) { paintLiquid(env, t, small); },
  };
};

const halftone: PainterFactory = (env) => {
  const rings: { x: number; y: number; t0: number; soft?: boolean }[] = [];
  let now = 0, lastPush = -1;
  return {
    click(x, y) { rings.push({ x, y, t0: now }); },
    frame(t) {
      now = t;
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const T = t * c.speed;
      const S = Math.max(4, (env.preview ? 9 : 18) * c.scale);
      if (pointerIn(env) && now - lastPush > 0.5) {
        const last = rings[rings.length - 1];
        if (!last || Math.hypot(last.x - m.x, last.y - m.y) > 40) {
          rings.push({ x: m.x, y: m.y, t0: now, soft: true });
          lastPush = now;
        }
      }
      while (rings.length && now - rings[0].t0 > 3) rings.shift();
      fillGround(env);
      const cx = w * (0.5 + 0.3 * Math.sin(T * 0.11)), cy = h * (0.5 + 0.3 * Math.cos(T * 0.13));
      const bands = rgb.length;
      ctx.beginPath();
      const byBand: number[][] = Array.from({ length: bands }, () => []);
      for (let y = S / 2; y < h; y += S) {
        for (let x = S / 2; x < w; x += S) {
          const d = Math.hypot(x - cx, y - cy);
          let v = Math.sin((d * 0.018) / c.scale - T * 1.2) * 0.6
            + Math.sin(((x * 0.8 + y * 0.45) * 0.009) / c.scale + T * 0.7) * 0.4;
          for (const r of rings) {
            const age = now - r.t0;
            const rd = Math.abs(Math.hypot(x - r.x, y - r.y) - age * 260);
            if (rd < 50) v += (1 - rd / 50) * (r.soft ? 0.7 : 1.4) * (1 - age / 3) * c.reactivity;
          }
          const rad = Math.max(0, (v + 1.1) / 2.6) * S * 0.48 * c.intensity;
          if (rad < 0.4) continue;
          const band = Math.max(0, Math.min(bands - 1, Math.floor(((x / w) * 0.7 + (y / h) * 0.3) * bands)));
          byBand[band].push(x, y, rad);
        }
      }
      byBand.forEach((dots, i) => {
        if (!dots.length) return;
        ctx.fillStyle = rgba(rgb[i], 0.8);
        ctx.beginPath();
        for (let q = 0; q < dots.length; q += 3) {
          ctx.moveTo(dots[q] + dots[q + 2], dots[q + 1]);
          ctx.arc(dots[q], dots[q + 1], dots[q + 2], 0, TAU);
        }
        ctx.fill();
      });
    },
  };
};

const horizon: PainterFactory = (env) => {
  let look = 0;
  return {
    frame(t, dt) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const T = t * c.speed;
      const hz = h * 0.56;
      const dark = isDarkGround(env);
      const ground = hexRgb(env.bg);
      const sky = ctx.createLinearGradient(0, 0, 0, hz);
      sky.addColorStop(0, env.bg);
      sky.addColorStop(1, rgba(rgb[2], dark ? 0.45 : 0.3));
      ctx.fillStyle = env.bg;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, hz);
      // The sun, cut by stripes.
      const R = Math.min(w, h) * 0.2, sx = w / 2 - look * 0.25, sy = hz - R * 0.35;
      const sg = ctx.createLinearGradient(0, sy - R, 0, sy + R);
      sg.addColorStop(0, rgba(rgb[0], 1));
      sg.addColorStop(1, rgba(rgb[2], 1));
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, w, hz);
      ctx.clip();
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(sx, sy, R, 0, TAU);
      ctx.fill();
      ctx.fillStyle = env.bg;
      ctx.globalAlpha = 0.9;
      for (let i = 0; i < 7; i++) ctx.fillRect(sx - R, sy + R * (0.05 + i * 0.14), R * 2, 2 + i * 1.4);
      ctx.globalAlpha = 1;
      ctx.restore();
      // The ground.
      const target = pointerIn(env) ? (m.x / w - 0.5) * 2 * Math.min(1.5, c.reactivity) : 0;
      look = ease(look, target, 0.04, dt);
      const focal = h * 0.9, camH = 1.2, travel = T * 2.2;
      const rowsN = env.preview ? 18 : 32, colsN = env.preview ? 22 : 44, span = 26;
      const pts: [number, number][][] = [];
      for (let r = 0; r < rowsN; r++) {
        const z = 1 + r - (travel % 1);
        const row: [number, number][] = [];
        for (let q = 0; q <= colsN; q++) {
          const u = (q / colsN - 0.5) * span;
          const wz = Math.floor(travel) + r;
          const edge = Math.max(0, Math.abs(u) - 2.2 * c.scale);
          const hill = (noise(u * 0.18, wz * 0.18, 0) * 0.5 + 0.5) * edge * 0.55 * c.intensity;
          row.push([w / 2 + ((u - look * 2) / z) * focal * 0.5, hz + ((camH - hill) / z) * focal * 0.5]);
        }
        pts.push(row);
      }
      ctx.lineWidth = 1;
      for (let r = pts.length - 1; r >= 0; r--) {
        const fade = 1 - r / pts.length;
        ctx.strokeStyle = rgba(rgb[(r >> 2) % 2 ? 4 : 1], 0.15 + 0.7 * fade);
        ctx.beginPath();
        pts[r].forEach(([x, y], q) => (q ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
      }
      ctx.strokeStyle = rgba(rgb[1], 0.35);
      for (let q = 0; q <= colsN; q++) {
        ctx.beginPath();
        for (let r = 0; r < pts.length; r++) {
          const [x, y] = pts[r][q];
          if (r) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
        }
        ctx.stroke();
      }
      const haze = ctx.createLinearGradient(0, hz - 4, 0, hz + h * 0.12);
      haze.addColorStop(0, rgba(ground, 0.9));
      haze.addColorStop(1, rgba(ground, 0));
      ctx.fillStyle = haze;
      ctx.fillRect(0, hz - 4, w, h * 0.12);
    },
  };
};

const orbits: PainterFactory = (env) => {
  let ox = 0, oy = 0;
  return {
    frame(t, dt) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      const T = t * c.speed * 0.25;
      fillGround(env);
      const follow = pointerIn(env);
      const tx = follow ? (m.x - w / 2) * 0.12 * c.reactivity : 0;
      const ty = follow ? (m.y - h / 2) * 0.12 * c.reactivity : 0;
      ox = ease(ox, tx, 0.05, dt);
      oy = ease(oy, ty, 0.05, dt);
      const cx = w * 0.5 + ox, cy = h * 0.5 + oy;
      const gap = Math.max(4, (env.preview ? 9 : 22) * c.scale);
      const maxR = Math.hypot(w, h) * 0.55;
      for (let k = 1; k * gap < maxR; k++) {
        const r = k * gap;
        const n = Math.max(6, Math.round((TAU * r) / (gap * 0.95)));
        const rot = (T * (0.6 + 0.9 * Math.sin(k * 0.37)) * (k % 2 ? 1 : -1)) / Math.sqrt(k);
        ctx.fillStyle = rgba(rgb[k % rgb.length], (0.35 + 0.55 * (1 - r / maxR)) * c.intensity);
        const rad = env.preview ? 1 : 1.8 + (k % 3) * 0.4;
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
          const a = (i / n) * TAU + rot;
          const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r * 0.92;
          if (x < -5 || x > w + 5 || y < -5 || y > h + 5) continue;
          ctx.moveTo(x + rad, y);
          ctx.arc(x, y, rad, 0, TAU);
        }
        ctx.fill();
      }
    },
  };
};

export interface Ring { x: number; y: number; t0: number; size: number; k: number; flat?: number }

/** Rings spreading on water, three edges each (Ripples, and the rain on Weather). Drops old rings. */
export function paintRipples(env: PainterEnv, rings: Ring[], now: number, alpha = 1) {
  const { ctx, c, rgb } = env;
  const life = 4.2;
  for (const r of rings) {
    const age = now - r.t0;
    if (age > life) continue;
    for (let e = 0; e < 3; e++) {
      const a = age - e * 0.28;
      if (a <= 0) continue;
      const rad = a * 70 * r.size * c.scale;
      const fade = (1 - age / life) * (1 - e * 0.3);
      ctx.strokeStyle = rgba(rgb[r.k % rgb.length], 0.75 * fade * c.intensity * alpha);
      ctx.lineWidth = 1.4 - e * 0.35;
      ctx.beginPath();
      ctx.ellipse(r.x, r.y, rad, rad * (r.flat || 1), 0, 0, TAU);
      ctx.stroke();
    }
  }
  while (rings.length && now - rings[0].t0 > 4.5) rings.shift();
}

const ripples: PainterFactory = (env) => {
  const rings: Ring[] = [];
  let now = 0, next = 0, lastMove = -1;
  return {
    click(x, y) { rings.push({ x, y, t0: now, size: 1.4 * Math.max(0.4, env.c.reactivity), k: 0 }); },
    frame(t) {
      now = t;
      const { ctx, w, h, c, mouse: m } = env;
      if (now > next) {
        rings.push({ x: Math.random() * w, y: Math.random() * h, t0: now, size: 0.6 + Math.random() * 0.9, k: (Math.random() * 6) | 0 });
        next = now + (0.25 + Math.random() * 0.9) / Math.max(0.1, c.speed);
      }
      if (pointerIn(env) && now - lastMove > 0.35 / Math.max(0.2, c.reactivity)) {
        rings.push({ x: m.x, y: m.y, t0: now, size: 0.5, k: 2 });
        lastMove = now;
      }
      const g = ctx.createLinearGradient(0, 0, 0, h);
      g.addColorStop(0, env.bg);
      g.addColorStop(1, rgba(env.rgb[5 % env.rgb.length], isDarkGround(env) ? 0.25 : 0.15));
      ctx.fillStyle = env.bg;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      paintRipples(env, rings, now);
    },
  };
};

const drift: PainterFactory = (env) => {
  type Star = { x: number; y: number; z: number; k: number; px: number | null; py: number };
  let stars: Star[] = [];
  let vx = 0, vy = 0;
  const spawn = (s: Star, far: boolean) => {
    s.x = (Math.random() - 0.5) * 2;
    s.y = (Math.random() - 0.5) * 2;
    s.z = far ? 1 : Math.random();
    s.k = (Math.random() * 6) | 0;
    s.px = null;
    return s;
  };
  return {
    resize() {
      stars = Array.from({ length: env.preview ? 160 : 650 }, () => spawn({ x: 0, y: 0, z: 1, k: 0, px: null, py: 0 }, false));
    },
    frame(_t, dt) {
      const { ctx, w, h, c, rgb, mouse: m } = env;
      fillGround(env, isDarkGround(env) ? 0.35 : 0.45);
      const follow = pointerIn(env);
      const steer = 0.6 * Math.min(1.5, c.reactivity);
      const tx = follow ? (m.x / w - 0.5) * steer : 0, ty = follow ? (m.y / h - 0.5) * steer : 0;
      vx = ease(vx, tx, 0.03, dt);
      vy = ease(vy, ty, 0.03, dt);
      const cx = w / 2 - vx * w * 0.4, cy = h / 2 - vy * h * 0.4;
      const f = Math.max(w, h) * 0.5 * c.scale;
      for (const s of stars) {
        s.z -= dt * 0.12 * c.speed;
        if (s.z <= 0.02) { spawn(s, true); continue; }
        const x = cx + (s.x / s.z) * f, y = cy + (s.y / s.z) * f;
        if (x < -50 || x > w + 50 || y < -50 || y > h + 50) { spawn(s, true); continue; }
        const near = 1 - s.z;
        const col = rgb[s.k % rgb.length];
        const a = Math.min(1, 0.25 + near * 1.1) * c.intensity;
        if (s.px != null) {
          ctx.strokeStyle = rgba(col, a);
          ctx.lineWidth = 0.6 + near * 2.4;
          ctx.beginPath();
          ctx.moveTo(s.px, s.py);
          ctx.lineTo(x, y);
          ctx.stroke();
        }
        ctx.fillStyle = rgba(col, a);
        ctx.fillRect(x - 0.7 - near, y - 0.7 - near, 1.4 + near * 2, 1.4 + near * 2);
        s.px = x;
        s.py = y;
      }
    },
  };
};

export const NEW_PAINTERS = {
  aurora,
  contours,
  silk,
  constellation,
  liquid,
  halftone,
  horizon,
  orbits,
  ripples,
  drift,
} satisfies Record<string, PainterFactory>;
