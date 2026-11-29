// Full class strings (not built dynamically) so Tailwind keeps them in the build.
export const CATEGORIES = {
  general: { label: 'General / Ragchew', block: 'bg-sky-800/80 border-sky-400/70 hover:bg-sky-700', dot: 'bg-sky-400' },
  emergency: { label: 'ARES / Emergency', block: 'bg-red-900/80 border-red-400/70 hover:bg-red-800', dot: 'bg-red-400' },
  weather: { label: 'Weather / SKYWARN', block: 'bg-cyan-900/80 border-cyan-400/70 hover:bg-cyan-800', dot: 'bg-cyan-400' },
  technical: { label: 'Technical', block: 'bg-violet-900/80 border-violet-400/70 hover:bg-violet-800', dot: 'bg-violet-400' },
  traffic: { label: 'Traffic / NTS', block: 'bg-amber-800/80 border-amber-400/70 hover:bg-amber-700', dot: 'bg-amber-400' },
  social: { label: 'Social / Club', block: 'bg-emerald-900/80 border-emerald-400/70 hover:bg-emerald-800', dot: 'bg-emerald-400' },
  swap: { label: 'Swap / Trade', block: 'bg-pink-900/80 border-pink-400/70 hover:bg-pink-800', dot: 'bg-pink-400' },
  other: { label: 'Other', block: 'bg-zinc-700/80 border-zinc-400/70 hover:bg-zinc-600', dot: 'bg-zinc-400' },
};
export const catOf = (id) => CATEGORIES[id] || CATEGORIES.general;
