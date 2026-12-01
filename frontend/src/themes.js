/**
 * Colour themes. The dashboard's Tailwind colours (zinc = the grays, amber = the accent, and the
 * status colours) are CSS variables (tailwind.config.js); each theme here gives them values, so no
 * page needs its own theme classes. The page's theme is <html data-theme="...">, saved per browser.
 *
 * This file is read by tailwind.config.js at build time (plain data, no browser code) and by the
 * app (names, labels, which themes are light).
 */
export const THEMES = [
  { id: 'dark', label: 'Dark', note: 'The original: charcoal with amber.' },
  { id: 'light', label: 'Light', note: 'Dark text on white, for bright rooms.', light: true },
  { id: 'blue', label: 'Blue', note: 'Navy with sky blue.' },
  { id: 'black', label: 'Black', note: 'True black, kind to OLED screens at night.' },
  { id: 'green', label: 'Green', note: 'Deep green with lime, like an old radio display.' },
  { id: 'purple', label: 'Purple', note: 'Plum with pink.' },
  { id: 'paper', label: 'Paper', note: 'Warm off-white with dark blue.', light: true },
  { id: 'system', label: 'Match this device', note: "Light or Dark, following the phone's or computer's setting." },
];

export const SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
// The palettes the pages use (see the frontend's class names). 'warn' is for notices and warnings
// (REBOOT NEEDED, "changed", "untested", caution boxes): always amber, whatever the theme's accent.
export const PALETTES = ['zinc', 'amber', 'warn', 'red', 'emerald', 'sky', 'violet', 'pink', 'cyan', 'orange', 'lime'];

/**
 * How each theme is built from Tailwind's palettes:
 *   neutral: palette for zinc (or { base, tint, amount }: zinc mixed toward a hue), dark950: override
 *   accent:  palette for amber
 *   light:   flip shades for a light background (grays fully; colours so text gets darker and
 *            tints lighter, while solid button colours stay put)
 */
export const RECIPES = {
  dark: { neutral: 'zinc', accent: 'amber' },
  light: { neutral: 'zinc', accent: 'amber', light: true },
  blue: { neutral: { base: 'slate', tint: 'blue', amount: 0.1 }, accent: 'sky', dark950: '#060b17', dark900: '#0c1426' },
  black: { neutral: 'neutral', accent: 'amber', dark950: '#000000', dark900: '#0b0b0b' },
  green: { neutral: { base: 'zinc', tint: 'emerald', amount: 0.14 }, accent: 'lime', dark950: '#05100b' },
  purple: { neutral: { base: 'zinc', tint: 'violet', amount: 0.14 }, accent: 'pink', dark950: '#0d0816' },
  paper: { neutral: 'stone', accent: 'blue', light: true },
};
