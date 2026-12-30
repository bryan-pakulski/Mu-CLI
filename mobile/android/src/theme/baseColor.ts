// The user's own background colour (web route_theme.js "Background colour"): the chosen colour
// is the canvas, and surfaces and hairlines are shaded from it. Keep the maths identical.

export type BaseSide = 'paper' | 'dusk';
export type BaseColors = Record<BaseSide, string | null>;

export const NO_BASE_COLORS: BaseColors = { paper: null, dusk: null };

const NAMES = ['surface', 'sunken', 'raised', 'hairline', 'hairline-strong'] as const;
// [white or black, percent] mixed into the base, in NAMES order.
const SHADES: Record<BaseSide, Array<[number, number]>> = {
  paper: [[255, 70], [0, 3], [255, 90], [0, 8], [0, 15]],
  dusk: [[255, 3], [0, 20], [255, 8], [255, 12], [255, 21]],
};

const channels = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb: number[]) => '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

function luminance(rgb: number[]): number {
  const [r, g, b] = rgb.map(v => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** A #rrggbb colour pulled back until text stays readable on it; null for anything else. */
export function readableBase(side: BaseSide, raw: string | null | undefined): string | null {
  const hex = String(raw ?? '').trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(hex)) return null;
  let rgb = channels(hex);
  const toward = side === 'paper' ? 255 : 0;
  while (side === 'paper' ? luminance(rgb) < 0.78 : luminance(rgb) > 0.035) {
    rgb = rgb.map(v => Math.round(v + (toward - v) * 0.08 + (toward ? 0.4 : -0.4)));
  }
  return toHex(rgb);
}

/** The app's colour overrides for a chosen base. */
export function baseShades(side: BaseSide, hex: string): Record<'canvas' | typeof NAMES[number], string> {
  const base = channels(hex);
  const out = { canvas: hex } as Record<'canvas' | typeof NAMES[number], string>;
  SHADES[side].forEach(([toward, percent], i) => {
    out[NAMES[i]] = toHex(base.map(v => v + (toward - v) * percent / 100));
  });
  return out;
}

/** The value the web page keeps under `mucli-base`. */
export function webBasePreference(colors: BaseColors): string {
  const all: Record<string, unknown> = {};
  (['paper', 'dusk'] as BaseSide[]).forEach(side => {
    const hex = colors[side];
    if (!hex) return;
    const vars: Record<string, string> = { '--wash-canvas': hex };
    SHADES[side].forEach(([toward, percent], i) => {
      vars[`--wash-${NAMES[i]}`] = `color-mix(in srgb, ${hex}, ${toward ? 'white' : 'black'} ${percent}%)`;
    });
    all[side] = { hex, vars };
  });
  return JSON.stringify(all);
}
