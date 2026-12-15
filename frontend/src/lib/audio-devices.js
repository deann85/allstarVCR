/**
 * Which speaker Listen plays on and which microphone Talk (and recording an announcement) uses, in
 * this browser. Remembered here only (localStorage): each computer has its own devices.
 *
 * Browsers only give the devices' names once the page may use a microphone, so the list shows
 * "Speaker 1", "Microphone 1"... until then, with a button to allow it. Choosing a speaker needs
 * Chrome or Edge (AudioContext/Audio setSinkId); elsewhere the system's choice is used.
 * '' = the system default (follows whatever the computer is set to).
 */
import { reactive } from 'vue';
import { micOpened, micClosed } from './audio-session';

const OUT_KEY = 'audioOutput';
const IN_KEY = 'audioInput';

export const devices = reactive({
  outputs: [], // [{ id, label }]
  inputs: [],
  output: localStorage.getItem(OUT_KEY) || '',
  input: localStorage.getItem(IN_KEY) || '',
  named: false, // the browser gave names (microphone allowed)
  canPickOutput:
    typeof window !== 'undefined' &&
    (typeof (window.AudioContext || {}).prototype?.setSinkId === 'function' || typeof HTMLMediaElement?.prototype?.setSinkId === 'function'),
  canList: typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.enumerateDevices),
});

const outputListeners = new Set();
/** Listen calls this so a new speaker choice moves the sound right away. */
export function onOutputChange(fn) {
  outputListeners.add(fn);
  return () => outputListeners.delete(fn);
}

export async function refreshDevices() {
  if (!devices.canList) return;
  let list = [];
  try {
    list = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  const pick = (kind, word) => {
    let n = 0;
    return list
      .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d) => ({ id: d.deviceId, label: d.label || `${word} ${++n}` }));
  };
  devices.outputs = pick('audiooutput', 'Speaker');
  devices.inputs = pick('audioinput', 'Microphone');
  devices.named = list.some((d) => d.label);
  // A remembered device that is unplugged: keep the choice (it comes back when plugged in) but the
  // engine falls back to the default meanwhile (see outputId / inputConstraint).
}

/** Asks for the microphone once, only so the browser tells us the devices' names. */
export async function allowNames() {
  micOpened();
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    s.getTracks().forEach((t) => t.stop());
  } catch {
    /* refused: numbered names stay */
  }
  micClosed();
  await refreshDevices();
}

export function setOutput(id) {
  devices.output = id || '';
  localStorage.setItem(OUT_KEY, devices.output);
  for (const fn of outputListeners) fn(outputId());
}
export function setInput(id) {
  devices.input = id || '';
  localStorage.setItem(IN_KEY, devices.input);
}

/** The speaker to use now: the chosen one if it is plugged in, else '' (default). */
export function outputId() {
  return devices.output && devices.outputs.some((d) => d.id === devices.output) ? devices.output : '';
}

/** getUserMedia audio constraints with the chosen microphone (when it is plugged in). */
export function inputConstraint(base) {
  const id = devices.input && devices.inputs.some((d) => d.id === devices.input) ? devices.input : '';
  return id ? { ...base, deviceId: { exact: id } } : base;
}

/** Sends a Web Audio context or an <audio> element to the chosen speaker; never throws. */
export async function routeTo(target, id = outputId()) {
  if (!target || typeof target.setSinkId !== 'function') return;
  try {
    // AudioContext takes '' for the default; so does HTMLMediaElement.
    if ((target.sinkId || '') !== id) await target.setSinkId(id);
  } catch {
    /* unplugged or not allowed: stays on the default */
  }
}

if (devices.canList) {
  refreshDevices();
  navigator.mediaDevices.addEventListener?.('devicechange', async () => {
    await refreshDevices();
    for (const fn of outputListeners) fn(outputId()); // a chosen speaker plugged back in
  });
}
