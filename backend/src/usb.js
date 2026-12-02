'use strict';
/**
 * USB drives for recordings. Finding them needs no root (lsblk reads udev's database); mounting and
 * ejecting does, so those go through the root helper (bin/node-manage.sh usb-mount / usb-eject).
 *
 * A drive the dashboard uses is mounted at <usbMountRoot>/<UUID> (default /media/allstarvcr), and
 * everything allstarVCR writes on it goes in one folder, allstarVCR/, laid out for people too:
 *
 *   allstarVCR/
 *     README.txt
 *     Recordings/
 *       Tuesday Night Net/
 *         2026-12-02 2000 Tuesday Night Net.mp3
 *         2026-12-02 2000 Tuesday Night Net.json   (when, which node, talker timeline)
 *       Other recordings/ ...
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileP = promisify(execFile);
const FSTYPES = ['vfat', 'exfat', 'ext4', 'ext3', 'ext2', 'ntfs', 'ntfs3'];
const UUID_RE = /^[A-Za-z0-9-]{4,40}$/;
const APP_DIR = 'allstarVCR';

/** Mount point of a drive the dashboard mounted. */
const mountPoint = (cfg, uuid) => path.join(cfg.usbMountRoot, uuid);
/** allstarVCR's folder on a drive. */
const appDir = (cfg, uuid) => path.join(mountPoint(cfg, uuid), APP_DIR);

/** True when `dir` is a mounted filesystem (not just an empty folder on the node's own disk). */
function isMounted(dir) {
  try {
    return fs.statSync(dir).dev !== fs.statSync(path.dirname(dir)).dev;
  } catch {
    return false;
  }
}

/** True when a drive is mounted where the dashboard expects it and allstarVCR's folder is writable. */
function ready(cfg, uuid) {
  if (!uuid || !UUID_RE.test(uuid)) return false;
  if (!cfg.ami?.mock && !isMounted(mountPoint(cfg, uuid))) return false;
  try {
    fs.accessSync(appDir(cfg, uuid), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function space(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
  } catch {
    return {};
  }
}

/**
 * USB drives with a filesystem allstarVCR can use: [{ uuid, label, fstype, sizeBytes, model, device,
 * mountedAt, ours, ready, freeBytes, totalBytes }]. Leaves out the disk the system runs from (a Pi
 * that boots from a USB SSD), so it can never be offered for unmounting.
 */
async function list(cfg) {
  if (cfg.ami?.mock) return mockList(cfg);
  let tree;
  try {
    const { stdout } = await execFileP('lsblk', ['-J', '-b', '-o', 'NAME,PATH,TRAN,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINT,MODEL,TYPE'], { timeout: 5000 });
    tree = JSON.parse(stdout).blockdevices || [];
  } catch {
    return [];
  }
  const out = [];
  const flat = (d, disk) => [{ ...d, disk }, ...(d.children || []).flatMap((c) => flat(c, disk))];
  for (const disk of tree) {
    const parts = flat(disk, disk);
    if (disk.tran !== 'usb') continue;
    // The system disk: anything on it mounted at /, /boot or /boot/firmware.
    if (parts.some((p) => ['/', '/boot', '/boot/firmware'].includes(p.mountpoint))) continue;
    for (const p of parts) {
      if (!FSTYPES.includes(p.fstype) || !p.uuid || !UUID_RE.test(p.uuid)) continue;
      const ours = p.mountpoint === mountPoint(cfg, p.uuid);
      out.push({
        uuid: p.uuid,
        label: p.label || '',
        fstype: p.fstype,
        sizeBytes: Number(p.size) || 0,
        model: (disk.model || '').trim(),
        device: p.path,
        mountedAt: p.mountpoint || '',
        ours,
        ready: ours && ready(cfg, p.uuid),
        ...(p.mountpoint ? space(p.mountpoint) : {}),
      });
    }
  }
  return out;
}

// Development (AMI_MOCK): one pretend drive, "mounted" when its folder exists.
const MOCK_UUID = 'MOCK-USB1';
function mockList(cfg) {
  const mp = mountPoint(cfg, MOCK_UUID);
  const mounted = fs.existsSync(mp);
  return [
    {
      uuid: MOCK_UUID,
      label: 'SANDISK 64',
      fstype: 'exfat',
      sizeBytes: 64e9,
      model: 'Cruzer Blade (simulated)',
      device: '/dev/sda1',
      mountedAt: mounted ? mp : '',
      ours: mounted,
      ready: mounted && ready(cfg, MOCK_UUID),
      ...(mounted ? space(mp) : {}),
    },
  ];
}
function mockMount(cfg, uuid) {
  fs.mkdirSync(appDir(cfg, uuid), { recursive: true });
}
function mockEject(cfg, uuid) {
  fs.rmSync(mountPoint(cfg, uuid), { recursive: true, force: true });
}

// ------------------------------------------------------------ names on the drive

/** A file or folder name that works on FAT, exFAT, NTFS and ext4, and reads well. */
function safeName(s, max = 80) {
  const out = String(s || '')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, max)
    .trim();
  if (!out || /^\.+$/.test(out)) return 'Untitled';
  // Names Windows keeps for devices.
  return /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(out) ? `_${out}` : out;
}

/** "2026-12-02 2000" in the station's time zone. */
function stamp(iso, timeZone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}${p.minute}`;
}

/** Where a recording goes on a drive, relative to allstarVCR/: Recordings/<folder>/<date time> <label>.<ext> */
function recordingPath(rec, folder, ext, timeZone) {
  const base = safeName(`${stamp(rec.startedAt, timeZone)} ${rec.label || 'Recording'}`, 100);
  return path.join('Recordings', safeName(folder, 60), `${base}.${ext}`);
}

const README = `allstarVCR recordings
=====================

This drive holds net recordings from an allstarVCR AllStar node dashboard.

Recordings/<net>/<date> <time> <name>.mp3   the recording (MP3, mono)
Recordings/<net>/<date> <time> <name>.json  details: when, which node, and who
                                            transmitted when (seconds into the MP3)

Times are the station's local time. You can copy, play or keep these files
anywhere. Use "Eject" on the dashboard's Recordings page before unplugging
the drive.
`;

function writeReadme(dir) {
  try {
    const f = path.join(dir, 'README.txt');
    if (!fs.existsSync(f)) fs.writeFileSync(f, README);
  } catch {
    /* read-only or full: not important */
  }
}

module.exports = { list, ready, isMounted, mountPoint, appDir, safeName, stamp, recordingPath, writeReadme, space, mockMount, mockEject, UUID_RE, FSTYPES, MOCK_UUID, APP_DIR };
