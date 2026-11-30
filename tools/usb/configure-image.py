#!/usr/bin/env python3
"""Put node settings into a copy of the allstarVCR PC installer image (what the Windows Node Builder
does), so the drive sets up the node with no screen or keyboard.

  configure-image.py IN.iso OUT.iso --settings FILE [--autostart]
  configure-image.py --check IMAGE.iso

FILE holds the Node Builder's settings lines, KEY='value' (bash single quotes), for example:
  FR_HOSTNAME='node123456'  FR_USER='asl'  FR_PASSWORD='...'  FR_TIMEZONE='America/Chicago'
  FR_WIFI_SSID=''  FR_WIFI_PSK='<64 hex>'  FR_WIFI_COUNTRY='US'  FR_WIFI_HIDDEN='0'
  AV_CALLSIGN='N0CALL'  AV_NODE_NUMBER='123456'  AV_NODE_PASSWORD='...'  AV_NODE_TYPE='hotspot'
  AV_AMI_SECRET='...'  AV_DASH_USER='admin'  AV_DASH_PASSWORD='...'  AV_APP_PORT='8080'
  AV_AUTO_UPDATES='yes'  AV_TIMEZONE='America/Chicago'  (AV_TLS_*, AV_WG44_CONF, AV_REG_IAX, AV_IAX_PORT optional)

--autostart: the drive installs by itself, without asking before it ERASES the computer's disk:
the boot menu starts the install after 10 seconds and the erase question is skipped. Only for a
computer with no screen or keyboard; never leave such a drive plugged into another computer.

The image has three spots made for this (tools/usb/build-usb.sh), each occurring exactly once:
  - /allstarvcr/node-settings.txt: 64 KiB starting with "#allstarvcr-empty-settings-slot:<id>#"
  - the BIOS menu's "# allstarvcr-autostart-isolinux / timeout 0000 / ontimeout avcrinst"
  - GRUB's "set default=0 / set timeout=-1 # allstarvcr-autostart-grub"
They are overwritten in place with text of the same length, so nothing else in the image moves.
The settings also record those three byte offsets (AVPC_*_OFFSET): at the end of the install the
installer erases the settings on the drive and points the countdown at "Boot from this computer's
disk", so the drive holds no passwords afterwards and a PC that still starts from it boots the
installed system instead of installing again.
"""
import argparse
import mmap
import re
import shutil
import sys

SLOT_PREFIX = b"#allstarvcr-empty-settings-slot:"
SLOT_SIZE = 65536
HEADER = b"#ALLSTARVCR-SETTINGS v1\n"
ISOLINUX = (b"# allstarvcr-autostart-isolinux\ntimeout 0000\nontimeout avcrinst",
            b"# allstarvcr-autostart-isolinux\ntimeout 0100\nontimeout avcrinst")
GRUB = (b"set default=0\nset timeout=-1 # allstarvcr-autostart-grub",
        b"set default=0\nset timeout=10 # allstarvcr-autostart-grub")
LINE = re.compile(r"^(FR|AV|AVPC)_[A-Z0-9_]+='([^']|'\\'')*'$")


def find_once(mm, needle, what):
    first = mm.find(needle)
    if first < 0:
        raise SystemExit(f"{what} not found: is this an allstarVCR PC installer image (and not already configured)?")
    if mm.find(needle, first + 1) >= 0:
        raise SystemExit(f"{what} occurs more than once in the image; refusing to change it")
    return first


def check(path):
    with open(path, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
        at = find_once(mm, SLOT_PREFIX, "the settings slot")
        if not re.fullmatch(rb"#allstarvcr-empty-settings-slot:[0-9a-f]{32}#\n\n*", mm[at:at + SLOT_SIZE]):
            raise SystemExit("the settings slot is not the expected 64 KiB")
        find_once(mm, ISOLINUX[0], "the BIOS menu countdown spot")
        find_once(mm, GRUB[0], "the GRUB menu countdown spot")
    print(f"{path}: settings slot and countdown spots OK")


def configure(src, dst, settings_file, autostart):
    lines = [l.rstrip("\r") for l in open(settings_file, encoding="utf-8").read().split("\n") if l.strip()]
    bad = [l.split("=", 1)[0] for l in lines if not LINE.match(l)]
    if bad:
        raise SystemExit(f"settings lines must look like KEY='value' (FR_/AV_ names): {', '.join(bad)}")
    lines = [l for l in lines if not l.startswith("AVPC_")]
    shutil.copyfile(src, dst)
    with open(dst, "r+b") as f, mmap.mmap(f.fileno(), 0) as mm:
        at = find_once(mm, SLOT_PREFIX, "the settings slot")
        offs = {"SLOT": at, "ISOLINUX": find_once(mm, ISOLINUX[0], "the BIOS menu countdown spot"),
                "GRUB": find_once(mm, GRUB[0], "the GRUB menu countdown spot")}
        # Where these are on the drive (the image is written byte for byte from its start), so the
        # installer can erase the settings and stop the countdown on the drive when it has finished.
        lines.append(f"AVPC_UNATTENDED='{1 if autostart else 0}'")
        lines += [f"AVPC_{k}_OFFSET='{v}'" for k, v in offs.items()]
        text = HEADER + ("\n".join(lines) + "\n#END\n").encode()
        if len(text) > SLOT_SIZE:
            raise SystemExit(f"the settings are too long ({len(text)} bytes; the slot holds {SLOT_SIZE})")
        mm[at:at + SLOT_SIZE] = text + b"\n" * (SLOT_SIZE - len(text))
        if autostart:
            for (old, new), i in ((ISOLINUX, offs["ISOLINUX"]), (GRUB, offs["GRUB"])):
                mm[i:i + len(old)] = new
        mm.flush()
    print(f"{dst}: settings written{' (installs WITHOUT asking)' if autostart else ''}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--check", metavar="IMAGE")
    ap.add_argument("src", nargs="?")
    ap.add_argument("dst", nargs="?")
    ap.add_argument("--settings")
    ap.add_argument("--autostart", action="store_true")
    a = ap.parse_args()
    if a.check:
        return check(a.check)
    if not (a.src and a.dst and a.settings):
        ap.error("IN.iso OUT.iso --settings FILE are required")
    configure(a.src, a.dst, a.settings, a.autostart)


if __name__ == "__main__":
    sys.exit(main())
