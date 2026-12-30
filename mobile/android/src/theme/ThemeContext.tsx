// Wash theme provider (spec §5.1, G§10.11; Mu revision 2, mobile_parity.md §4).
//
// Preferences, persisted per device under the web's names (`theme`, `palette`, `glass`,
// `decoration`):
// - theme: `system | paper | dusk` (light / dark); legacy `light`/`dark` migrate on read.
// - palette: null (Wash) or one of tokens.json palettes (Darcula, One, Material, Tokyo Night).
//   Palettes are flat: no glass, no watercolour (as on the web).
// - scenery: null (Classic: each destination keeps its own scene and accent) or a tokens.json
//   scenery pack (Desert, Forest, Ocean, Space), which paints every destination with its watercolour
//   and recolours the accent. Wash only: flat palettes ignore it.
// - accent: null (Automatic: each destination, or the scenery pack, keeps its own) or a tokens.json
//   accent, which recolours the accent everywhere, in every theme and palette.
// - glass: 0–100 (default 60), the Wash theme's glass strength.
// - decoration: "Reduce decoration" swaps the watercolour for a flat canvas (G§6.2.5).
// - text scale: percent of the design text size (tokens.json density.text_scale, 85–120); smaller
//   packs more on screen. Text (and its line height) scales on top of the system font size.
// The provider also tracks the current destination (the tab), whose accent tints the chrome, and
// renders the status bar so its icons match the active theme.

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useColorScheme } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ACCENTS, PALETTES, SCENERY, themeFor, type AccentName, type DestinationName, type PaletteName, type SceneryName, type Theme, type Tone3 } from './tokens';
import { textScale as TEXT_SCALE } from './wash.generated';
import { NO_BASE_COLORS, baseShades, readableBase, type BaseColors, type BaseSide } from './baseColor';

export type ThemePreference = 'system' | 'paper' | 'dusk';
export type ThemeName = 'paper' | 'dusk';

export const THEME_STORAGE_KEY = '@mucli/theme';
export const DECORATION_STORAGE_KEY = '@mucli/reduce-decoration';
export const PALETTE_STORAGE_KEY = '@mucli/palette';
export const SCENERY_STORAGE_KEY = '@mucli/scenery';
export const ACCENT_STORAGE_KEY = '@mucli/accent';
export const GLASS_STORAGE_KEY = '@mucli/glass';
export const BASE_COLOR_STORAGE_KEY = '@mucli/base-color';
export const GLASS_DEFAULT = 60;
export const TEXT_SCALE_STORAGE_KEY = '@mucli/text-scale';
export const TEXT_SCALE_RANGE = TEXT_SCALE;

/** A stored text size (percent), clamped to the range and its step; the default when unset. */
export function parseTextScale(raw: string | number | null | undefined): number {
  const n = raw == null || raw === '' ? TEXT_SCALE.default : Number(raw);
  if (!Number.isFinite(n)) return TEXT_SCALE.default;
  const stepped = Math.round(n / TEXT_SCALE.step) * TEXT_SCALE.step;
  return Math.max(TEXT_SCALE.min, Math.min(TEXT_SCALE.max, stepped));
}

export function parsePalette(raw: string | null | undefined): PaletteName | null {
  return raw && (PALETTES as readonly string[]).includes(raw) ? (raw as PaletteName) : null;
}

/** A stored scenery pack; anything else (including 'classic') is Classic (null). */
export function parseScenery(raw: string | null | undefined): SceneryName | null {
  return raw && (SCENERY as readonly string[]).includes(raw) ? (raw as SceneryName) : null;
}

/** A stored accent; anything else (including 'auto') is Automatic (null). */
export function parseAccent(raw: string | null | undefined): AccentName | null {
  return raw && (ACCENTS as readonly string[]).includes(raw) ? (raw as AccentName) : null;
}

export function parseGlass(raw: string | null | undefined): number {
  const n = raw == null || raw === '' ? GLASS_DEFAULT : Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : GLASS_DEFAULT;
}

/** Normalise a stored value; `light`/`dark` are the pre-Wash names. */
export function parseThemePreference(raw: string | null | undefined): ThemePreference {
  switch (raw) {
    case 'paper': case 'light': return 'paper';
    case 'dusk': case 'dark': return 'dusk';
    default: return 'system';
  }
}

export function resolveThemeName(preference: ThemePreference, scheme: string | null | undefined): ThemeName {
  if (preference === 'paper' || preference === 'dusk') return preference;
  return scheme === 'dark' ? 'dusk' : 'paper';
}

export type ThemeContextValue = Theme & {
  /** The resolved theme. */
  name: ThemeName;
  isDark: boolean;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
  /** Flip between Paper and Dusk (pins the preference). */
  toggleTheme: () => void;
  reduceDecoration: boolean;
  setReduceDecoration: (on: boolean) => void;
  /** null = the Wash theme. */
  palette: PaletteName | null;
  setPalette: (palette: PaletteName | null) => void;
  /** The watercolour scenery pack in effect (null: Classic, or a flat palette is chosen). */
  scenery: SceneryName | null;
  /** The stored choice, kept while a flat palette is chosen. */
  sceneryChoice: SceneryName | null;
  setScenery: (scenery: SceneryName | null) => void;
  /** The chosen accent; null = Automatic (each destination, or the scenery pack, keeps its own). */
  accentChoice: AccentName | null;
  setAccent: (accent: AccentName | null) => void;
  /** Glass strength 0–100 (Wash only; palettes and reduced decoration are flat). */
  glass: number;
  setGlass: (glass: number) => void;
  /** Surfaces are solid: a palette, reduced decoration or glass at 0. */
  flat: boolean;
  /** The destination on screen (the tab) and its accent. */
  destination: DestinationName;
  setDestination: (destination: DestinationName) => void;
  accent: Tone3;
  /** Text size in percent of the design (100 = as designed). */
  textScale: number;
  setTextScale: (percent: number) => void;
  /** The user's own background per side (Wash only); null is the standard one. */
  baseColors: BaseColors;
  setBaseColor: (side: BaseSide, hex: string | null) => void;
};

const noop = () => undefined;

const DEFAULT_THEME = themeFor('paper');

const ThemeContext = createContext<ThemeContextValue>({
  ...DEFAULT_THEME,
  name: 'paper',
  isDark: false,
  preference: 'system',
  setPreference: noop,
  toggleTheme: noop,
  reduceDecoration: false,
  setReduceDecoration: noop,
  palette: null,
  setPalette: noop,
  scenery: null,
  sceneryChoice: null,
  setScenery: noop,
  accentChoice: null,
  setAccent: noop,
  glass: GLASS_DEFAULT,
  setGlass: noop,
  flat: false,
  destination: 'chat',
  setDestination: noop,
  accent: DEFAULT_THEME.colors.destination.chat,
  textScale: TEXT_SCALE.default,
  setTextScale: noop,
  baseColors: NO_BASE_COLORS,
  setBaseColor: noop,
});

export function ThemeProvider({ children, statusBar = true }: { children: React.ReactNode; statusBar?: boolean }) {
  const scheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [reduceDecoration, setReduceDecorationState] = useState(false);
  const [palette, setPaletteState] = useState<PaletteName | null>(null);
  const [sceneryChoice, setSceneryState] = useState<SceneryName | null>(null);
  const [accentChoice, setAccentState] = useState<AccentName | null>(null);
  const [glass, setGlassState] = useState(GLASS_DEFAULT);
  const [destination, setDestinationState] = useState<DestinationName>('chat');
  const [textScale, setTextScaleState] = useState<number>(TEXT_SCALE.default);

  const [baseColors, setBaseColors] = useState<BaseColors>(NO_BASE_COLORS);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [themeRaw, decorationRaw, paletteRaw, glassRaw, scaleRaw, sceneryRaw, accentRaw, baseRaw] = await Promise.all([
          AsyncStorage.getItem(THEME_STORAGE_KEY),
          AsyncStorage.getItem(DECORATION_STORAGE_KEY),
          AsyncStorage.getItem(PALETTE_STORAGE_KEY),
          AsyncStorage.getItem(GLASS_STORAGE_KEY),
          AsyncStorage.getItem(TEXT_SCALE_STORAGE_KEY),
          AsyncStorage.getItem(SCENERY_STORAGE_KEY),
          AsyncStorage.getItem(ACCENT_STORAGE_KEY),
          AsyncStorage.getItem(BASE_COLOR_STORAGE_KEY),
        ]);
        if (cancelled) return;
        // Only touch state when storage differs from the defaults, so a
        // first launch does not re-render the whole tree.
        const stored = parseThemePreference(themeRaw);
        if (stored !== 'system') setPreferenceState(stored);
        if (decorationRaw === '1') setReduceDecorationState(true);
        const storedPalette = parsePalette(paletteRaw);
        if (storedPalette) setPaletteState(storedPalette);
        const storedScenery = parseScenery(sceneryRaw);
        if (storedScenery) setSceneryState(storedScenery);
        const storedAccent = parseAccent(accentRaw);
        if (storedAccent) setAccentState(storedAccent);
        const storedGlass = parseGlass(glassRaw);
        if (storedGlass !== GLASS_DEFAULT) setGlassState(storedGlass);
        const storedScale = parseTextScale(scaleRaw);
        if (storedScale !== TEXT_SCALE.default) setTextScaleState(storedScale);
        if (baseRaw) {
          const stored = JSON.parse(baseRaw) as Partial<BaseColors>;
          setBaseColors({ paper: readableBase('paper', stored.paper), dusk: readableBase('dusk', stored.dusk) });
        }
      } catch {
        // Storage unavailable: keep following the OS.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(noop);
  }, []);

  const setReduceDecoration = useCallback((on: boolean) => {
    setReduceDecorationState(on);
    AsyncStorage.setItem(DECORATION_STORAGE_KEY, on ? '1' : '0').catch(noop);
  }, []);

  const setPalette = useCallback((next: PaletteName | null) => {
    setPaletteState(next);
    AsyncStorage.setItem(PALETTE_STORAGE_KEY, next ?? '').catch(noop);
  }, []);

  const setScenery = useCallback((next: SceneryName | null) => {
    setSceneryState(next);
    AsyncStorage.setItem(SCENERY_STORAGE_KEY, next ?? 'classic').catch(noop);
  }, []);

  const setAccent = useCallback((next: AccentName | null) => {
    setAccentState(next);
    AsyncStorage.setItem(ACCENT_STORAGE_KEY, next ?? 'auto').catch(noop);
  }, []);

  const setGlass = useCallback((next: number) => {
    const value = parseGlass(String(next));
    setGlassState(value);
    AsyncStorage.setItem(GLASS_STORAGE_KEY, String(value)).catch(noop);
  }, []);

  const setTextScale = useCallback((next: number) => {
    const value = parseTextScale(next);
    setTextScaleState(value);
    AsyncStorage.setItem(TEXT_SCALE_STORAGE_KEY, String(value)).catch(noop);
  }, []);

  const setDestination = useCallback((next: DestinationName) => {
    setDestinationState(prev => (prev === next ? prev : next));
  }, []);

  const name = resolveThemeName(preference, scheme);
  const toggleTheme = useCallback(() => setPreference(name === 'dusk' ? 'paper' : 'dusk'), [name, setPreference]);
  const scenery = palette ? null : sceneryChoice;
  const setBaseColor = useCallback((side: BaseSide, hex: string | null) => {
    setBaseColors(prev => {
      const next = { ...prev, [side]: readableBase(side, hex) };
      AsyncStorage.setItem(BASE_COLOR_STORAGE_KEY, JSON.stringify(next)).catch(noop);
      return next;
    });
  }, []);

  const base = palette ? null : baseColors[name];
  const theme = useMemo(() => {
    const chosen = themeFor(name, palette, scenery, accentChoice);
    return base ? { ...chosen, colors: { ...chosen.colors, ...baseShades(name, base) } } : chosen;
  }, [name, palette, scenery, accentChoice, base]);

  const value = useMemo<ThemeContextValue>(() => ({
    ...theme,
    name,
    isDark: name === 'dusk',
    preference,
    setPreference,
    toggleTheme,
    reduceDecoration,
    setReduceDecoration,
    palette,
    setPalette,
    scenery,
    sceneryChoice,
    setScenery,
    accentChoice,
    setAccent,
    glass,
    setGlass,
    flat: reduceDecoration || palette != null || glass === 0,
    destination,
    setDestination,
    accent: theme.colors.destination[destination],
    textScale,
    setTextScale,
    baseColors,
    setBaseColor,
  }), [baseColors, setBaseColor, theme, name, preference, reduceDecoration, palette, scenery, sceneryChoice, accentChoice, glass, destination, textScale,
       setPreference, setReduceDecoration, setPalette, setScenery, setAccent, setGlass, setDestination, setTextScale, toggleTheme]);

  return (
    <ThemeContext.Provider value={value}>
      {statusBar ? <StatusBar style={name === 'dusk' ? 'light' : 'dark'} /> : null}
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
