/**
 * Finds the other half of a speakerphone (or headset): picking its speaker should also pick its
 * microphone, and the other way round, so the node is heard on it and your voice comes from it.
 * Plain ESM with no Vue, so backend/test/speakerphone-match.test.js can run it.
 *
 * Devices are { id, label, group } as enumerateDevices gives them (group = groupId: the browser's
 * "same physical device" tag). A partner is the device of the other kind that is:
 *   1. named the same once the role words are taken out ("Speakers (Jabra Speak 510)" and
 *      "Microphone (Jabra Speak 510)"; "Headset Earphone (X)" and "Headset Microphone (X)"), or
 *   2. else the only device of the other kind in the same group.
 * The computer's own sound (built-in speakers and microphone, HDMI) is never paired: someone using the
 * laptop's microphone may well want other speakers.
 * The browser's "default" and "communications" entries are never partners.
 */

const ROLE = /\b(speaker|speakers|headphones|earphone|microphone|mic|hands-?free|headset|stereo|output|input|audio)\b/gi;
const BUILT_IN = /\b(built-?in|internal|realtek|array|hdmi|displayport|display audio|nvidia|amd high definition|intel smart sound|macbook)\b/i;
const NOT_A_DEVICE = /^(default|communications)$/i;

/** The name without words saying which half it is: "Microphone (Jabra Speak 510)" -> "jabra speak 510". */
export function stripRole(label) {
  return String(label || '')
    .replace(ROLE, '')
    .replace(/[()[\]\s,-]+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The partner of `id` among `others` (the other kind's list), or null.
 * @param {{id:string,label:string,group?:string}[]} own  the list `id` is in
 * @param {{id:string,label:string,group?:string}[]} others  the other kind's list
 */
export function partnerOf(id, own, others) {
  if (!id) return null;
  const d = own.find((x) => x.id === id);
  if (!d || NOT_A_DEVICE.test(d.id) || BUILT_IN.test(d.label)) return null; // the computer's own sound: leave the other alone
  const pool = others.filter((o) => o.id && !NOT_A_DEVICE.test(o.id) && !BUILT_IN.test(o.label));
  const name = stripRole(d.label);
  if (name) {
    const same = pool.filter((o) => stripRole(o.label) === name);
    if (same.length === 1) return same[0];
    // two with the same name (a Bluetooth gadget's music and call halves): prefer the same group
    if (same.length > 1) return same.find((o) => d.group && o.group === d.group) || same[0];
  }
  if (d.group) {
    const grouped = pool.filter((o) => o.group === d.group);
    if (grouped.length === 1) return grouped[0];
  }
  return null;
}

/** The speaker whose name contains a gadget's name ("Jabra SPEAK 510 USB" -> "Speakers (Jabra Speak 510)"), or null. */
export function outputNamed(name, outputs) {
  const want = stripRole(name).replace(/\b(usb|bt|bluetooth|wireless)\b/g, '').replace(/\s+/g, ' ').trim();
  if (want.length < 3) return null;
  const hits = outputs.filter((o) => !NOT_A_DEVICE.test(o.id) && !BUILT_IN.test(o.label) && stripRole(o.label).includes(want));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * After a speakerphone's button is paired: what to pick so its sound and microphone are used too.
 * The gadget's own name when the button came from it (a USB report names it), else the half already
 * picked. Returns { output, input } (ids, '' = leave as is).
 */
export function choiceAfterPairing(button, { output, input, outputs, inputs }) {
  const named = button?.product ? outputNamed(button.product, outputs) : null;
  if (named) {
    const mic = partnerOf(named.id, outputs, inputs);
    return { output: named.id, input: mic ? mic.id : '' };
  }
  if (output) {
    const mic = partnerOf(output, outputs, inputs);
    if (mic) return { output, input: mic.id };
  }
  if (input) {
    const spk = partnerOf(input, inputs, outputs);
    if (spk) return { output: spk.id, input };
  }
  return { output: '', input: '' };
}
