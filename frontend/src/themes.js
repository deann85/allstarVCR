/**
 * The built-in themes. The dashboard's Tailwind colours (zinc = the grays, amber = the accent, sky =
 * the second colour, and the status colours) are CSS variables (tailwind.config.js); each theme here
 * gives them values, so no page needs its own theme classes. The page's theme is
 * <html data-theme="...">, saved per browser. Recipe fields: src/theme-build.js.
 *
 * Plain data: read by tailwind.config.js at build time and by the app (Themes page, previews).
 */
export { SHADES, PALETTES } from './theme-build.js';

export const GROUPS = [
  { id: 'classic', label: 'Classic' },
  { id: 'colour', label: 'Colourful' },
  { id: 'retro', label: 'Retro & sci-fi' },
  { id: 'light', label: 'Light' },
  { id: 'special', label: 'Special purpose' },
];

export const THEMES = [
  { id: 'dark', group: 'classic', label: 'Dark', note: 'The original: charcoal with amber.' },
  { id: 'black', group: 'classic', label: 'Black', note: 'True black, kind to OLED screens at night.' },
  { id: 'blue', group: 'classic', label: 'Blue', note: 'Navy with sky blue.' },
  { id: 'system', group: 'classic', label: 'Match this device', note: "Light or Dark, following the phone's or computer's setting." },

  { id: 'green', group: 'colour', label: 'Green', note: 'Deep green with lime, like an old radio display.' },
  { id: 'purple', group: 'colour', label: 'Purple', note: 'Plum with pink.' },
  { id: 'ocean', group: 'colour', label: 'Ocean', note: 'Deep teal water with cyan.' },
  { id: 'sunset', group: 'colour', label: 'Sunset', note: 'Warm dusk browns with orange and rose.' },
  { id: 'crimson', group: 'colour', label: 'Crimson', note: 'Dark wine with rose red.' },
  { id: 'aurora', group: 'colour', label: 'Aurora', note: 'Night sky indigo with green and violet glows.' },

  { id: 'starship', group: 'retro', label: 'Starship', note: 'A starship bridge console: black, orange and lavender, pill-shaped bars.' },
  { id: 'amberterm', group: 'retro', label: 'Amber terminal', note: 'Amber phosphor on black, typewriter letters, square corners.' },
  { id: 'phosphor', group: 'retro', label: 'Green screen', note: 'Green phosphor CRT, typewriter letters, square corners.' },
  { id: 'boatanchor', group: 'retro', label: 'Boat anchor', note: 'Bakelite brown and dial-lamp gold, like a 1950s receiver.' },

  { id: 'light', group: 'light', label: 'Light', note: 'Dark text on white, for bright rooms.', light: true },
  { id: 'paper', group: 'light', label: 'Paper', note: 'Warm off-white with dark blue.', light: true },
  { id: 'mint', group: 'light', label: 'Mint', note: 'Cool pale green with teal.', light: true },
  { id: 'sand', group: 'light', label: 'Sand', note: 'Desert beige with terracotta, rounded.', light: true },

  { id: 'contrast', group: 'special', label: 'High contrast', note: 'Black, white and yellow, with strong borders and bigger text.' },
  { id: 'night', group: 'special', label: 'Night vision', note: 'Dim and red, to keep your eyes adjusted to the dark.' },
  { id: 'field', group: 'special', label: 'Field day', note: 'Light and extra large, for a laptop in the sun.', light: true },
];

/** How each built-in theme is built (fields: src/theme-build.js). */
export const RECIPES = {
  dark: { neutral: 'zinc', accent: 'amber' },
  light: { neutral: 'zinc', accent: 'amber', light: true },
  blue: { neutral: 'slate', tint: 'blue', tintAmount: 0.1, accent: 'sky', page: '#060b17', panel: '#0c1426' },
  black: { neutral: 'neutral', accent: 'amber', page: '#000000', panel: '#0b0b0b' },
  green: { neutral: 'zinc', tint: 'emerald', tintAmount: 0.14, accent: 'lime', page: '#05100b' },
  purple: { neutral: 'zinc', tint: 'violet', tintAmount: 0.14, accent: 'pink', page: '#0d0816' },
  paper: { neutral: 'stone', accent: 'blue', light: true },

  ocean: { neutral: 'slate', tint: 'cyan', tintAmount: 0.16, accent: 'cyan', second: 'teal', page: '#03141b', radius: 1.4 },
  sunset: { neutral: 'stone', tint: 'orange', tintAmount: 0.12, accent: 'orange', second: 'rose', page: '#160c08' },
  crimson: { neutral: 'zinc', tint: 'rose', tintAmount: 0.14, accent: 'rose', second: 'fuchsia', page: '#12060a' },
  aurora: { neutral: 'slate', tint: 'indigo', tintAmount: 0.18, accent: 'emerald', second: 'violet', page: '#070a1c', radius: 1.6 },

  starship: {
    neutral: 'neutral',
    tint: 'violet',
    tintAmount: 0.08,
    accent: '#ff9c33',
    second: '#9c9cff',
    page: '#000000',
    panel: '#0b0a12',
    font: 'condensed',
    radius: 3,
    scale: 1.05,
  },
  amberterm: { neutral: 'neutral', tint: 'amber', tintAmount: 0.28, accent: '#ffb000', page: '#0a0700', panel: '#120d02', font: 'mono', radius: 0 },
  phosphor: { neutral: 'neutral', tint: 'green', tintAmount: 0.3, accent: '#33ff66', second: 'lime', page: '#010a03', panel: '#04120a', font: 'mono', radius: 0 },
  boatanchor: { neutral: 'stone', tint: '#8a5a2b', tintAmount: 0.22, accent: '#f5c04a', second: 'orange', page: '#140d07', panel: '#21160d', font: 'serif', radius: 0.6 },

  mint: { neutral: 'slate', tint: 'teal', tintAmount: 0.1, accent: 'teal', light: true, radius: 1.4 },
  sand: { neutral: 'stone', tint: 'amber', tintAmount: 0.12, accent: '#c2410c', second: 'teal', light: true, font: 'rounded', radius: 2 },

  contrast: {
    neutral: 'neutral',
    accent: 'yellow',
    second: 'cyan',
    page: '#000000',
    panel: '#0a0a0a',
    over: { 800: '#6b6b6b', 700: '#8a8a8a', 500: '#bdbdbd', 400: '#d6d6d6', 300: '#eeeeee', 200: '#ffffff' },
    scale: 1.15,
  },
  night: { neutral: 'neutral', tint: 'red', tintAmount: 0.45, accent: 'red', second: 'orange', page: '#000000', panel: '#0a0303', dim: 0.62 },
  field: { neutral: 'zinc', accent: 'blue', light: true, scale: 1.2, over: { 800: '#a1a1aa' } },
};
