/**
 * Title styles saved before Title Studio: CSS-only `site_name_style` fields, still read as they are (the header, the
 * sign-in page), and the per-character shapes they may name. New designs are Title Studio documents
 * (`site_name_style.mytitle`). The dashboard's copy is ui/src/lib/wordart-presets.ts.
 */

export interface SiteNameStyle {
  /** Editable MyTitle title and sticker. Absent on CSS-only styles. */
  mytitle?: import('@youeye/branding').Design;
  mytitleRevision?: string;
  showHeaderLogo?: boolean;
  fontFamily: string;
  fontSize: string;
  fontWeight: number;
  letterSpacing: string;
  color: string;
  gradient: {
    enabled: boolean;
    from: string;
    to: string;
    direction: string;
  } | null;
  textShadow: string;
  textTransform: string;
  textStroke?: string;
  transform?: string;
  /** ID of a per-character shape preset (e.g. 'char-wave') */
  charShapeId?: string;
  /** Intensity for per-character shape (0-2, default 1) */
  charShapeIntensity?: number;
}

// ─── Per-character shapes ─────────────────────────────────────

/** Per-character shape: each letter gets an individual transform based on its index */
export interface CharacterShapePreset {
  id: string;
  name: string;
  type: 'character';
  scalable: boolean;
  charTransform: (index: number, total: number, intensity: number) => string;
}

export const CHARACTER_SHAPE_PRESETS: CharacterShapePreset[] = [
  {
    id: 'char-wave', name: 'Wave', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const y = Math.sin((i / Math.max(total - 1, 1)) * Math.PI * 2) * 8 * intensity;
      return `translateY(${y.toFixed(1)}px)`;
    },
  },
  {
    id: 'char-arc', name: 'Arc', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const mid = (total - 1) / 2;
      const y = -Math.pow((i - mid) / Math.max(mid, 1), 2) * 12 * intensity;
      const r = ((i - mid) / Math.max(mid, 1)) * -6 * intensity;
      return `translateY(${y.toFixed(1)}px) rotate(${r.toFixed(1)}deg)`;
    },
  },
  {
    id: 'char-valley', name: 'Valley', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const mid = (total - 1) / 2;
      const y = Math.pow((i - mid) / Math.max(mid, 1), 2) * 12 * intensity;
      const r = ((i - mid) / Math.max(mid, 1)) * 6 * intensity;
      return `translateY(${y.toFixed(1)}px) rotate(${r.toFixed(1)}deg)`;
    },
  },
  {
    id: 'char-bounce', name: 'Bounce', type: 'character', scalable: true,
    charTransform: (i, _total, intensity) => {
      const y = (i % 2 === 0 ? -6 : 6) * intensity;
      return `translateY(${y.toFixed(1)}px)`;
    },
  },
  {
    id: 'char-fan', name: 'Fan', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const mid = (total - 1) / 2;
      const r = ((i - mid) / Math.max(mid, 1)) * 15 * intensity;
      return `rotate(${r.toFixed(1)}deg)`;
    },
  },
  {
    id: 'char-cascade', name: 'Cascade', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const y = (i / Math.max(total - 1, 1)) * 14 * intensity;
      return `translateY(${y.toFixed(1)}px)`;
    },
  },
  {
    id: 'char-zoom', name: 'Zoom', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const mid = (total - 1) / 2;
      const s = 1 + (1 - Math.abs(i - mid) / Math.max(mid, 1)) * 0.4 * intensity;
      return `scale(${s.toFixed(2)})`;
    },
  },
  {
    id: 'char-spiral', name: 'Spiral', type: 'character', scalable: true,
    charTransform: (i, total, intensity) => {
      const r = (i / Math.max(total - 1, 1)) * 30 * intensity;
      const y = Math.sin((i / Math.max(total - 1, 1)) * Math.PI) * 8 * intensity;
      return `rotate(${r.toFixed(1)}deg) translateY(${y.toFixed(1)}px)`;
    },
  },
];

/** The style of a server without a saved one. */
export const DEFAULT_STYLE: SiteNameStyle = {
  fontFamily: 'Montserrat',
  fontSize: '1.5rem',
  fontWeight: 800,
  letterSpacing: '0.02em',
  textTransform: 'none',
  color: '#ffffff',
  gradient: null,
  textShadow: 'none',
};

// ─── Shared constants ─────────────────────────────────────────

export const TLD_OPTIONS = [
  // Local network TLDs
  { value: '.local', label: '.local', group: 'local' },
  { value: '.home', label: '.home', group: 'local' },
  { value: '.lan', label: '.lan', group: 'local' },
  { value: '.test', label: '.test', group: 'local' },
  { value: '.internal', label: '.internal', group: 'local' },
  // Public TLDs
  { value: '.com', label: '.com', group: 'real' },
  { value: '.net', label: '.net', group: 'real' },
  { value: '.org', label: '.org', group: 'real' },
  { value: '.io', label: '.io', group: 'real' },
  { value: '.dev', label: '.dev', group: 'real' },
  { value: '.app', label: '.app', group: 'real' },
  { value: '.me', label: '.me', group: 'real' },
  { value: '.co', label: '.co', group: 'real' },
  { value: '.xyz', label: '.xyz', group: 'real' },
  { value: '.cloud', label: '.cloud', group: 'real' },
  { value: '.sh', label: '.sh', group: 'real' },
  { value: '.cc', label: '.cc', group: 'real' },
  { value: '.tv', label: '.tv', group: 'real' },
  { value: '.info', label: '.info', group: 'real' },
  { value: '.pro', label: '.pro', group: 'real' },
  // Custom — sentinel value; UI shows a text input when selected
  { value: '__custom__', label: 'Other…', group: 'custom' },
];
