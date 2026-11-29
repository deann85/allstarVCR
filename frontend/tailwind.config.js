/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js}'],
  theme: {
    extend: {
      fontFamily: {
        mono: ['"JetBrains Mono"', '"Fira Code"', '"IBM Plex Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: {
        'glow-green': '0 0 18px -2px rgba(52, 211, 153, 0.55)',
        'glow-red': '0 0 18px -2px rgba(239, 68, 68, 0.6)',
        'glow-amber': '0 0 14px -2px rgba(245, 158, 11, 0.55)',
      },
    },
  },
  plugins: [],
};
