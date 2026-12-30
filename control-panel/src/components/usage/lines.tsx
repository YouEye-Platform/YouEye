"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { axisLabel, niceTop, type Measure, type Tick } from "./format";

export interface Point { at: number; value: number | null }

/** The parts of a line without a gap; what wasn't measured is left out, never drawn as 0. */
function pieces(points: ReadonlyArray<{ x: number; y: number | null }>): string[] {
  const out: string[] = [];
  let piece = "";
  for (const { x, y } of points) {
    if (y === null) { if (piece) out.push(piece); piece = ""; } else piece += `${piece ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }
  return piece ? [...out, piece] : out;
}

/** The small line of a row: from 0, on the scale it is given. Its numbers are in the row, so it is only drawn. */
export function SmallLine({ series, top, width = 100 }: { series: ReadonlyArray<number | null>; top: number; width?: number }) {
  const height = 26;
  const points = series.map((value, index) => ({
    x: 1 + (width - 2) * index / Math.max(1, series.length - 1), y: value === null ? null : height - 2 - (height - 4) * Math.min(1, value / top),
  }));
  return (
    <svg className="inline-block align-middle" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={`M1 ${height - 1.5}H${width - 1}`} stroke="var(--usage-grid)" />
      {pieces(points).map((d, index) => <path key={index} d={d} fill="none" stroke="var(--usage-1)" strokeWidth="1.5" strokeLinejoin="round" />)}
    </svg>
  );
}

export function useWidth<E extends HTMLElement>(fallback: number) {
  const ref = useRef<E>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth) setWidth(element.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const HEIGHT = 130;
const LEFT = 52;
const RIGHT = 6;
const TOP = 8;
const BOTTOM = 24;

/**
 * One measure over a time. The pointer, a finger or the arrow keys read any point of it; for a screen reader it is a
 * slider over the time whose value is said in words.
 */
export function UsageChart({ measure, points, from, to, ticks, label, summary, valueText, timeText, locale }: {
  measure: Measure;
  points: readonly Point[];
  from: number;
  to: number;
  ticks: readonly Tick[];
  label: string;
  summary: string;
  valueText: (value: number | null) => string;
  timeText: (at: number) => string;
  locale: string;
}) {
  const [box, width] = useWidth<HTMLElement>(420);
  const [at, setAt] = useState<number | null>(null);
  const plot = useRef<SVGRectElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [tipWidth, setTipWidth] = useState(90);
  const described = useId();
  const top = niceTop(measure, Math.max(0, ...points.map((point) => point.value ?? 0)));
  const inner = Math.max(40, width - LEFT - RIGHT);
  const x = (time: number) => LEFT + inner * Math.min(1, Math.max(0, (time - from) / Math.max(1, to - from)));
  const y = (value: number) => TOP + (HEIGHT - TOP - BOTTOM) * (1 - Math.min(1, value / top));
  const lines = pieces(points.map((point) => ({ x: x(point.at), y: point.value === null ? null : y(point.value) })));
  const last = points.length - 1;
  const index = at === null ? null : Math.min(at, last);
  const chosen = index === null ? null : points[index];

  useLayoutEffect(() => { if (tip.current) setTipWidth(tip.current.offsetWidth); }, [index, width]);
  // A finger's reading stays until another place is touched.
  useEffect(() => {
    if (at === null) return;
    const away = (event: PointerEvent) => { if (event.pointerType !== "mouse" && !plot.current?.contains(event.target as Node)) setAt(null); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [at]);

  const point = (clientX: number) => {
    const rect = box.current?.getBoundingClientRect();
    if (!rect || last < 0) return;
    const time = from + (to - from) * (clientX - rect.left - LEFT) / inner;
    let nearest = 0;
    points.forEach((candidate, candidateIndex) => { if (Math.abs(candidate.at - time) < Math.abs(points[nearest].at - time)) nearest = candidateIndex; });
    setAt(nearest);
  };
  const shownTicks = ticks.length > 4 && width < 420 ? ticks.filter((_, tickIndex) => tickIndex % 2 === 0) : ticks;

  return (
    <figure ref={box} className="relative m-0 min-w-0" style={{ minHeight: HEIGHT }}>
      <svg width={width} height={HEIGHT} viewBox={`0 0 ${width} ${HEIGHT}`} className="block max-w-full overflow-visible text-[12px] tabular-nums">
        {[0, top / 2, top].map((value) => (
          <g key={value}>
            <line x1={LEFT} x2={width - RIGHT} y1={y(value)} y2={y(value)} stroke="var(--usage-grid)" />
            <text x={LEFT - 8} y={y(value) + 4} textAnchor="end" fill="var(--muted-foreground)">{axisLabel(measure, value, locale)}</text>
          </g>
        ))}
        {shownTicks.map((tick) => (
          <text key={tick.x} x={LEFT + inner * tick.x} y={HEIGHT - 4} fill="var(--muted-foreground)"
            textAnchor={tick.x > 0.94 ? "end" : tick.x < 0.04 ? "start" : "middle"}>{tick.label}</text>
        ))}
        {lines.map((d, piece) => {
          const [first, end] = [/^M(\S+)/.exec(d)![1], /(\S+) \S+$/.exec(d)![1].replace(/^.*[ML]/, "")];
          return (
            <g key={piece}>
              <path d={`${d}L${end} ${y(0)}L${first} ${y(0)}Z`} fill="var(--usage-1)" opacity=".1" />
              <path d={d} fill="none" stroke="var(--usage-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
            </g>
          );
        })}
        {chosen && (
          <g>
            <line x1={x(chosen.at)} x2={x(chosen.at)} y1={TOP} y2={HEIGHT - BOTTOM} stroke="var(--muted-foreground)" />
            {chosen.value !== null && <circle cx={x(chosen.at)} cy={y(chosen.value)} r="4.5" fill="var(--usage-1)" stroke="var(--background)" strokeWidth="2" />}
          </g>
        )}
        <rect
          ref={plot} x={LEFT} y={0} width={inner + RIGHT} height={HEIGHT - BOTTOM} fill="transparent"
          className="usage-plot cursor-crosshair" tabIndex={0} role="slider" aria-label={label} aria-describedby={described}
          aria-valuemin={0} aria-valuemax={Math.max(0, last)} aria-valuenow={index ?? Math.max(0, last)}
          aria-valuetext={points.length ? ((read) => `${timeText(read.at)}, ${valueText(read.value)}`)(points[index ?? last]) : valueText(null)}
          onPointerMove={(event) => { if (event.pointerType === "mouse" || event.buttons) point(event.clientX); }}
          onPointerDown={(event) => point(event.clientX)}
          onPointerLeave={(event) => { if (event.pointerType === "mouse") setAt(null); }}
          onBlur={() => setAt(null)}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || last < 0) return;
            if (event.key === "Escape") return setAt(null);
            const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageUp: 8, PageDown: -8 }[event.key];
            const next = event.key === "Home" ? 0 : event.key === "End" ? last : step === undefined ? null : Math.min(last, Math.max(0, (index ?? last) + step));
            if (next === null) return;
            event.preventDefault();
            setAt(next);
          }}
        />
      </svg>
      <figcaption id={described} className="sr-only">{summary}</figcaption>
      {chosen && (
        <div ref={tip} className="pointer-events-none absolute z-10 whitespace-nowrap rounded-lg border bg-card px-2.5 py-1.5 text-[12.5px] shadow-md"
          style={{ left: Math.max(0, Math.min(width - tipWidth, x(chosen.at) - tipWidth / 2)), top: Math.max(-34, (chosen.value === null ? HEIGHT / 2 : y(chosen.value)) - 58) }} aria-hidden="true">
          <b className="block text-sm font-semibold tabular-nums">{valueText(chosen.value)}</b>{timeText(chosen.at)}
        </div>
      )}
    </figure>
  );
}
