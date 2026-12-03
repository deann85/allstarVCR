<script setup>
/** The small menu on a favorite: its color tag, and (when the station uses folders) its folder. */
import { favorites, FAV_COLORS, colorLabel, updateFavorite, saveOrder } from '../lib/favorites';

const props = defineProps({ f: { type: Object, required: true }, at: { type: String, default: '' } });
defineOptions({ inheritAttrs: false });
const emit = defineEmits(['close']);

function setColor(c) {
  emit('close');
  if (c !== (props.f.color || '')) updateFavorite(props.f, { color: c });
}
/** Moves it to the end of a folder ('' = no folder), keeping everything else in place. */
function moveToFolder(folder) {
  emit('close');
  if (folder === (props.f.folder || '')) return;
  const rest = favorites.list.filter((x) => x.id !== props.f.id);
  let at = rest.length;
  for (let i = rest.length - 1; i >= 0; i--) {
    if ((rest[i].folder || '') === folder) {
      at = i + 1;
      break;
    }
  }
  rest.splice(at, 0, { ...props.f, folder });
  saveOrder(
    rest.map((x) => ({ id: x.id, folder: x.folder || '' })),
    undefined,
    folder ? `Moved ${props.f.node} to "${folder}"` : `${props.f.node} is no longer in a folder`
  );
}
</script>

<template>
  <button class="fixed inset-0 z-20 cursor-default" aria-hidden="true" tabindex="-1" @click="emit('close')"></button>
  <div :class="at" class="absolute z-30 w-64 rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-left shadow-2xl" role="dialog" :aria-label="`Color and folder for ${f.node}`" @keydown.esc="emit('close')">
    <div class="label mb-2">Color</div>
    <div class="flex flex-wrap gap-1.5">
      <button
        type="button"
        class="flex h-7 w-7 items-center justify-center rounded-full border-2 text-xs text-zinc-500"
        :class="!f.color ? 'border-amber-400' : 'border-zinc-600'"
        title="No color"
        aria-label="No color"
        :aria-pressed="!f.color"
        @click="setColor('')"
      >
        ⊘
      </button>
      <button
        v-for="c in FAV_COLORS"
        :key="c.key"
        type="button"
        class="h-7 w-7 rounded-full border-2 transition hover:scale-110"
        :class="f.color === c.key ? 'border-white' : 'border-transparent'"
        :style="{ background: c.hex }"
        :title="colorLabel(c.key)"
        :aria-label="colorLabel(c.key)"
        :aria-pressed="f.color === c.key"
        @click="setColor(c.key)"
      ></button>
    </div>
    <template v-if="favorites.folders.length">
      <div class="label mb-1 mt-3">Folder</div>
      <select class="input py-1 text-xs" :value="f.folder || ''" :aria-label="`Folder for ${f.node}`" @change="moveToFolder($event.target.value)">
        <option value="">— Not in a folder —</option>
        <option v-for="n in favorites.folders" :key="n" :value="n">{{ n }}</option>
      </select>
    </template>
    <p v-else class="mt-3 text-[11px] text-zinc-500">Want folders? Use <b>Organize</b> → <b>+ Folder</b>.</p>
  </div>
</template>
