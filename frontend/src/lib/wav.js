/**
 * Browser-side audio conversion for announcements: decodes whatever the browser can play (a
 * microphone recording in WebM/Opus or MP4, an MP3, OGG, M4A or WAV file), mixes it to mono,
 * resamples it to 16 kHz and returns a 16-bit PCM WAV Blob. The node then does the final
 * conversion (8 kHz, filtering, normalizing) with sox, so it never has to read those formats.
 */
const RATE = 16000;

export async function toWav(blobOrBuffer) {
  const data = blobOrBuffer instanceof ArrayBuffer ? blobOrBuffer : await blobOrBuffer.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(data.slice(0));
  } finally {
    ctx.close?.();
  }
  const frames = Math.ceil(decoded.duration * RATE);
  if (!frames) throw new Error('That audio is empty');
  const off = new OfflineAudioContext(1, frames, RATE); // one output channel: the browser mixes down
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  return encode(pcm, RATE);
}

function encode(samples, rate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Uploads audio to the library. Raw bytes (for .ulaw/.gsm) go as they are; the node sorts it out. */
export async function uploadAnnouncement(blob, { title = '', name = '', source = 'upload' } = {}) {
  const q = new URLSearchParams({ title, name, source });
  const res = await fetch(`/api/announcements?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}
