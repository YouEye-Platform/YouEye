/**
 * The nine live wallpapers YouEye had before the gallery, as painters. Constants, formulas, layers,
 * alphas and colours are the earlier components' own; only the plumbing moved to the frame governor
 * (it owns the canvas, the frame loop, resizing and the pointer). Time is the governor's `t` (seconds
 * since the wallpaper started) where the components read the wall clock; particles that moved once
 * per frame move by `dt * 60`, so they keep their speed at the governor's 20 or 30 frames a second.
 */

import { TAU, rgba, type PainterEnv, type PainterFactory } from "./painter";

const clear = (env: PainterEnv) => {
  env.ctx.fillStyle = env.bg;
  env.ctx.fillRect(0, 0, env.w, env.h);
};
/** 1 at 60 frames a second. */
const step = (dt: number) => dt * 60;

const flowingLines: PainterFactory = (env) => {
  const ripples: { x: number; y: number; time: number }[] = [];
  let now = 0;
  return {
    click(x, y) {
      ripples.push({ x, y, time: now });
      if (ripples.length > 5) ripples.shift();
    },
    frame(t) {
      now = t;
      const { ctx, rgb: colors, c: customization, mouse } = env;
      const width = env.w, height = env.h;
      const time = t * customization.speed;
      clear(env);
      const lineCount = Math.floor(12 * customization.scale);
      const spacing = height / (lineCount + 1);
      for (let i = 0; i < lineCount; i++) {
        const yBase = spacing * (i + 1);
        const color = colors[i % colors.length];
        ctx.strokeStyle = rgba(color, customization.intensity * 0.3);
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let x = 0; x <= width; x += 4) {
          const noise1 = Math.sin(x * 0.003 + time + i * 0.7) * 40;
          const noise2 = Math.sin(x * 0.007 + time * 1.3 + i) * 20;
          const noise3 = Math.cos(x * 0.002 + time * 0.5 + i * 0.3) * 30;
          const dx = x - mouse.x;
          const dy = yBase + noise1 + noise2 + noise3 - mouse.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const push = dist < 150 ? (1 - dist / 150) * 50 * customization.reactivity : 0;
          const pushDir = dy > 0 ? 1 : -1;
          let rippleOffset = 0;
          for (const ripple of ripples) {
            const elapsed = t - ripple.time;
            if (elapsed < 2) {
              const rdx = x - ripple.x;
              const rdy = yBase - ripple.y;
              const rdist = Math.sqrt(rdx * rdx + rdy * rdy);
              const wave = Math.sin(rdist * 0.05 - elapsed * 6) * 20;
              const falloff = Math.max(0, 1 - elapsed / 2) * Math.max(0, 1 - rdist / 400);
              rippleOffset += wave * falloff;
            }
          }
          const y = yBase + noise1 + noise2 + noise3 + push * pushDir + rippleOffset;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    },
  };
};

const interactiveDots: PainterFactory = (env) => ({
  frame(t) {
    const { ctx, rgb: colors, c: customization, mouse } = env;
    const time = t * customization.speed;
    clear(env);
    const spacing = Math.max(4, Math.floor(40 * customization.scale));
    const cols = Math.ceil(env.w / spacing) + 1;
    const rows = Math.ceil(env.h / spacing) + 1;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const x = col * spacing;
        const y = row * spacing;
        const dx = x - mouse.x;
        const dy = y - mouse.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const pulse = Math.sin(time * 2 + x * 0.02 + y * 0.02) * 0.5 + 0.5;
        const reach = 200 * customization.reactivity;
        const proximity = dist < reach ? 1 - dist / reach : 0;
        const size = 2 * customization.intensity + pulse * 2 + proximity * 4;
        const color = colors[(row + col) % colors.length];
        const alpha = (0.3 + pulse * 0.3 + proximity * 0.4) * customization.intensity;
        ctx.beginPath();
        ctx.arc(x, y, size, 0, TAU);
        ctx.fillStyle = rgba(color, Math.min(1, alpha));
        ctx.fill();
      }
    }
  },
});

const verticalBars: PainterFactory = (env) => ({
  frame(t) {
    const { ctx, rgb: colors, c: customization, mouse } = env;
    const width = env.w, height = env.h;
    const time = t * customization.speed;
    clear(env);
    const barWidth = Math.max(4, Math.floor(8 * customization.scale));
    const gap = Math.max(2, Math.floor(4 * customization.scale));
    const totalBar = barWidth + gap;
    const barCount = Math.ceil(width / totalBar);
    for (let i = 0; i < barCount; i++) {
      const x = i * totalBar;
      const h1 = Math.sin(i * 0.1 + time) * 0.3;
      const h2 = Math.sin(i * 0.05 + time * 0.7) * 0.2;
      const h3 = Math.cos(i * 0.08 + time * 1.2) * 0.15;
      const dist = Math.abs(x - mouse.x);
      const reach = 150 * customization.reactivity;
      const mouseFactor = dist < reach ? (1 - dist / reach) * 0.3 : 0;
      const heightFactor = (0.3 + h1 + h2 + h3 + mouseFactor) * customization.intensity;
      const barHeight = Math.max(10, heightFactor * height);
      const color = colors[Math.floor((i + time * 2) % colors.length)];
      ctx.fillStyle = rgba(color, Math.min(1, (0.4 + mouseFactor) * customization.intensity));
      ctx.fillRect(x, height - barHeight, barWidth, barHeight);
    }
  },
});

const horizontalBars: PainterFactory = (env) => ({
  frame(t) {
    const { ctx, rgb: colors, c: customization, mouse } = env;
    const width = env.w, height = env.h;
    const time = t * customization.speed;
    clear(env);
    const barHeight = Math.max(4, Math.floor(8 * customization.scale));
    const gap = Math.max(2, Math.floor(4 * customization.scale));
    const totalBar = barHeight + gap;
    const barCount = Math.ceil(height / totalBar);
    for (let i = 0; i < barCount; i++) {
      const y = i * totalBar;
      const w1 = Math.sin(i * 0.12 + time) * 0.3;
      const w2 = Math.cos(i * 0.06 + time * 0.8) * 0.2;
      const w3 = Math.sin(i * 0.09 + time * 1.5) * 0.15;
      const dist = Math.abs(y - mouse.y);
      const reach = 120 * customization.reactivity;
      const mouseFactor = dist < reach ? (1 - dist / reach) * 0.3 : 0;
      const widthFactor = (0.3 + w1 + w2 + w3 + mouseFactor) * customization.intensity;
      const barWidth = Math.max(10, widthFactor * width);
      const xOffset = Math.sin(i * 0.15 + time * 0.5) * 50;
      const color = colors[Math.floor((i + time * 2) % colors.length)];
      ctx.fillStyle = rgba(color, Math.min(1, (0.3 + mouseFactor) * customization.intensity));
      ctx.fillRect(xOffset, y, barWidth, barHeight);
    }
  },
});

const slidingEase: PainterFactory = (env) => {
  let bars: { current: number; target: number; nextChange: number }[] = [];
  const ease = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  return {
    frame(t) {
      const { ctx, rgb: colors, c: customization, mouse } = env;
      const width = env.w, height = env.h;
      const time = t; // the earlier component did not multiply by speed here
      clear(env);
      const barHeight = Math.max(6, Math.floor(12 * customization.scale));
      const gap = Math.max(2, Math.floor(4 * customization.scale));
      const totalBar = barHeight + gap;
      const barCount = Math.ceil(height / totalBar);
      if (bars.length !== barCount) {
        bars = Array.from({ length: barCount }, () => ({
          current: Math.random() * 0.5 + 0.1,
          target: Math.random() * 0.7 + 0.1,
          nextChange: time + Math.random() * 3,
        }));
      }
      for (let i = 0; i < barCount; i++) {
        const bar = bars[i];
        const y = i * totalBar;
        if (time > bar.nextChange) {
          bar.current = bar.target;
          bar.target = Math.random() * 0.7 + 0.1;
          bar.nextChange = time + (2 + Math.random() * 3) / customization.speed;
        }
        const progress = Math.min(
          1,
          (time - (bar.nextChange - (2 + Math.random() * 3) / customization.speed)) /
            ((2 + Math.random() * 3) / customization.speed),
        );
        const eased = ease(Math.max(0, Math.min(1, progress)));
        const widthFactor = bar.current + (bar.target - bar.current) * eased;
        const dist = Math.abs(y - mouse.y);
        const reach = 100 * customization.reactivity;
        const mouseFactor = dist < reach ? (1 - dist / reach) * 0.2 : 0;
        const barWidth = (widthFactor + mouseFactor) * width * customization.intensity;
        const color = colors[i % colors.length];
        ctx.fillStyle = rgba(color, Math.min(1, (0.35 + mouseFactor) * customization.intensity));
        ctx.fillRect(0, y, Math.max(0, barWidth), barHeight);
      }
    },
  };
};

interface Particle {
  x: number; y: number; vx: number; vy: number; life: number; size: number; colorIdx: number;
}

const dotParticles: PainterFactory = (env) => {
  let particles: Particle[] = [];
  let ambient: Particle[] | null = null; // spawned on the first frame, once the size is known
  const spawnAmbient = () => {
    const count = Math.floor(30 * env.c.scale * (env.preview ? 0.5 : 1));
    ambient = Array.from({ length: count }, () => ({
      x: Math.random() * env.w,
      y: Math.random() * env.h,
      vx: (Math.random() - 0.5) * 0.5,
      vy: (Math.random() - 0.5) * 0.5,
      life: 1,
      size: 1 + Math.random() * 3,
      colorIdx: Math.floor(Math.random() * 6),
    }));
  };
  return {
    resize() { ambient = null; },
    click(x, y) {
      const customization = env.c;
      const count = Math.floor(20 * customization.intensity);
      for (let i = 0; i < count; i++) {
        const angle = (TAU * i) / count + Math.random() * 0.5;
        const speed = (2 + Math.random() * 4) * customization.speed;
        particles.push({
          x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
          life: 1, size: 2 + Math.random() * 4, colorIdx: Math.floor(Math.random() * 6),
        });
      }
    },
    frame(t, dtReal) {
      const { ctx, rgb: colors, c: customization } = env;
      const width = env.w, height = env.h;
      const k = step(dtReal);
      clear(env);
      if (!ambient) spawnAmbient();
      const dt = 0.016 * customization.speed * k;
      particles = particles.filter((p) => {
        p.x += p.vx * k;
        p.y += p.vy * k;
        p.vy += 0.05 * k; // gravity
        p.vx *= Math.pow(0.99, k); // friction
        p.life -= dt * 0.5;
        if (p.life <= 0) return false;
        const color = colors[p.colorIdx % colors.length];
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * p.life, 0, TAU);
        ctx.fillStyle = rgba(color, Math.min(1, p.life * customization.intensity));
        ctx.fill();
        return true;
      });
      const time = t; // the earlier component did not multiply by speed here
      for (const p of ambient ?? []) {
        p.x += Math.sin(time + p.y * 0.01) * 0.3 * customization.speed * k;
        p.y += Math.cos(time + p.x * 0.01) * 0.3 * customization.speed * k;
        if (p.x < 0) p.x = width;
        if (p.x > width) p.x = 0;
        if (p.y < 0) p.y = height;
        if (p.y > height) p.y = 0;
        const pulse = Math.sin(time * 2 + p.x * 0.01) * 0.3 + 0.7;
        const color = colors[p.colorIdx % colors.length];
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * pulse, 0, TAU);
        ctx.fillStyle = rgba(color, Math.min(1, 0.2 * pulse * customization.intensity));
        ctx.fill();
      }
    },
  };
};

const WAVY_LAYERS = [
  { freq: 0.003, amp: 60, speed: 0.5, yOffset: 0.3 },
  { freq: 0.005, amp: 40, speed: 0.7, yOffset: 0.5 },
  { freq: 0.004, amp: 50, speed: 0.3, yOffset: 0.7 },
  { freq: 0.006, amp: 35, speed: 0.9, yOffset: 0.4 },
  { freq: 0.002, amp: 70, speed: 0.4, yOffset: 0.6 },
];

const smoothWavy: PainterFactory = (env) => ({
  frame(t) {
    const { ctx, rgb: colors, c: customization, mouse } = env;
    const width = env.w, height = env.h;
    const time = t * customization.speed;
    clear(env);
    const layerCount = Math.min(WAVY_LAYERS.length, Math.ceil(5 * customization.scale));
    for (let l = 0; l < layerCount; l++) {
      const layer = WAVY_LAYERS[l];
      const color = colors[l % colors.length];
      const baseY = height * layer.yOffset;
      ctx.beginPath();
      ctx.lineWidth = 2;
      ctx.strokeStyle = rgba(color, 0.25 * customization.intensity);
      for (let x = 0; x <= width; x += 3) {
        const wave1 = Math.sin(x * layer.freq + time * layer.speed) * layer.amp * customization.intensity;
        const wave2 = Math.sin(x * layer.freq * 1.5 + time * layer.speed * 0.7 + l) * layer.amp * 0.5;
        const wave3 = Math.cos(x * layer.freq * 0.5 + time * layer.speed * 1.2) * layer.amp * 0.3;
        const dx = x - mouse.x;
        const dy = baseY + wave1 + wave2 + wave3 - mouse.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const push = dist < 150 ? (1 - dist / 150) * 30 * customization.reactivity : 0;
        const pushDir = dy > 0 ? 1 : -1;
        const y = baseY + wave1 + wave2 + wave3 + push * pushDir;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      // Fill below the wave for a layered look
      ctx.lineTo(width, height);
      ctx.lineTo(0, height);
      ctx.closePath();
      ctx.fillStyle = rgba(color, 0.05 * customization.intensity);
      ctx.fill();
    }
  },
});

const flowingRibbons: PainterFactory = (env) => ({
  frame(t) {
    const { ctx, rgb: colors, c: customization, mouse } = env;
    const time = t * customization.speed;
    clear(env);
    const spacing = Math.max(4, Math.floor(30 * customization.scale));
    const cols = Math.ceil(env.w / spacing) + 2;
    const rows = Math.ceil(env.h / spacing) + 2;
    const points: { x: number; y: number }[][] = [];
    for (let row = 0; row < rows; row++) {
      points[row] = [];
      for (let col = 0; col < cols; col++) {
        const baseX = col * spacing;
        const baseY = row * spacing;
        const waveX = Math.sin(baseY * 0.01 + time) * 15 * customization.intensity;
        const waveY = Math.cos(baseX * 0.01 + time * 0.8) * 15 * customization.intensity;
        const dx = baseX + waveX - mouse.x;
        const dy = baseY + waveY - mouse.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const pushRadius = 150 * customization.reactivity;
        let pushX = 0, pushY = 0;
        if (dist < pushRadius && dist > 0) {
          const force = (1 - dist / pushRadius) * 30;
          pushX = (dx / dist) * force;
          pushY = (dy / dist) * force;
        }
        points[row][col] = { x: baseX + waveX + pushX, y: baseY + waveY + pushY };
      }
    }
    ctx.lineWidth = 1;
    for (let row = 0; row < rows; row++) {
      ctx.strokeStyle = rgba(colors[row % colors.length], 0.2 * customization.intensity);
      ctx.beginPath();
      for (let col = 0; col < cols; col++) {
        const p = points[row][col];
        if (col === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
    for (let col = 0; col < cols; col++) {
      ctx.strokeStyle = rgba(colors[col % colors.length], 0.15 * customization.intensity);
      ctx.beginPath();
      for (let row = 0; row < rows; row++) {
        const p = points[row][col];
        if (row === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      }
      ctx.stroke();
    }
  },
});

/** The Flowing Dots component's own hash noise. */
function pseudoNoise(x: number, y: number, seed: number) {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 113.5) * 43758.5453;
  return n - Math.floor(n);
}
function smoothNoise(x: number, y: number, seed: number) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const n00 = pseudoNoise(ix, iy, seed), n10 = pseudoNoise(ix + 1, iy, seed);
  const n01 = pseudoNoise(ix, iy + 1, seed), n11 = pseudoNoise(ix + 1, iy + 1, seed);
  const nx0 = n00 + sx * (n10 - n00);
  const nx1 = n01 + sx * (n11 - n01);
  return nx0 + sy * (nx1 - nx0);
}

const flowingDots: PainterFactory = (env) => {
  let dots: { x: number; y: number; size: number; colorIdx: number; seed: number }[] | null = null;
  return {
    resize() { dots = null; },
    frame(t, dtReal) {
      const { ctx, rgb: colors, c: customization, mouse } = env;
      const width = env.w, height = env.h;
      const time = t * customization.speed;
      const k = step(dtReal);
      clear(env);
      if (!dots) {
        const dotCount = Math.floor(150 * customization.scale * (env.preview ? 0.4 : 1));
        dots = Array.from({ length: dotCount }, () => ({
          x: Math.random() * width,
          y: Math.random() * height,
          size: 1.5 + Math.random() * 3,
          colorIdx: Math.floor(Math.random() * 6),
          seed: Math.random() * 100,
        }));
      }
      for (const dot of dots) {
        const noiseScale = 0.003 * customization.scale;
        const angle = smoothNoise(dot.x * noiseScale, dot.y * noiseScale, time * 0.1 + dot.seed) * Math.PI * 4;
        const speed = 0.8 * customization.speed;
        dot.x += Math.cos(angle) * speed * k;
        dot.y += Math.sin(angle) * speed * k;
        const dx = dot.x - mouse.x;
        const dy = dot.y - mouse.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const reach = 120 * customization.reactivity;
        if (dist < reach && dist > 0) {
          const force = (1 - dist / reach) * 2;
          dot.x += (dx / dist) * force * k;
          dot.y += (dy / dist) * force * k;
        }
        if (dot.x < -10) dot.x = width + 10;
        if (dot.x > width + 10) dot.x = -10;
        if (dot.y < -10) dot.y = height + 10;
        if (dot.y > height + 10) dot.y = -10;
        const color = colors[dot.colorIdx % colors.length];
        const pulse = Math.sin(time * 2 + dot.seed) * 0.3 + 0.7;
        ctx.beginPath();
        ctx.arc(dot.x, dot.y, dot.size * pulse, 0, TAU);
        ctx.fillStyle = rgba(color, Math.min(1, 0.4 * pulse * customization.intensity));
        ctx.fill();
      }
    },
  };
};

export const CLASSIC_PAINTERS = {
  "flowing-lines": flowingLines,
  "interactive-dots": interactiveDots,
  "vertical-bars": verticalBars,
  "horizontal-bars": horizontalBars,
  "sliding-ease": slidingEase,
  "dot-particles": dotParticles,
  "smooth-wavy": smoothWavy,
  "flowing-ribbons": flowingRibbons,
  "flowing-dots": flowingDots,
} satisfies Record<string, PainterFactory>;
