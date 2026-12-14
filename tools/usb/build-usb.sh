#!/usr/bin/env bash
# Builds the allstarVCR PC installer: a USB drive image (hybrid ISO, BIOS and UEFI) that installs
# Debian 12, AllStarLink 3 and allstarVCR on an old 64-bit PC with no questions except "erase this
# disk?", then shows a setup screen at first boot (deploy/pc-setup.sh).
#
#   tools/usb/build-usb.sh [WORKDIR]        (default WORKDIR: ./usb-build)
#
# Needs no root: apt runs in a private folder to collect the packages, xorriso rewrites the official
# Debian installer image. Needs: curl, gpg, apt-get, apt-ftparchive, dpkg-deb, 7z, openssl, xorriso
# (set XORRISO=/path/to/xorriso if it isn't on PATH).
#
# What goes on the drive:
#   - the official Debian 12 netinst image (signature-checked against the Debian CD signing key)
#   - /allstarvcr/pool: every package AllStarLink 3 (with the Pi appliance's Cockpit, Allmon3,
#     firewalld), text to speech and allstarVCR need, with dependencies, so no internet is needed
#     to install (it is needed at first boot: the node registers with AllStarLink)
#   - /allstarvcr/src: this repository (the first-boot setup and node configuration scripts)
#   - preseed.cfg, pick-disk.sh, late.sh, and a boot menu entry "Install allstarVCR node"
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
WORK=$(mkdir -p "${1:-$PWD/usb-build}" && cd "${1:-$PWD/usb-build}" && pwd)
XORRISO=${XORRISO:-xorriso}
DEB_VER=${DEB_VER:-12.15.0}
DEB_ISO=debian-$DEB_VER-amd64-netinst.iso
DEB_URL=${DEB_URL:-https://cdimage.debian.org/cdimage/archive/$DEB_VER/amd64/iso-cd}
DEBIAN_CD_KEY=DF9B9C49EAA9298432589D76DA87E80D6294BE9B # Debian CD signing key
ASL_REPOS_DEB=https://repo.allstarlink.org/public/asl-apt-repos.deb12_all.deb
# What the installed node gets (with their dependencies and recommended packages)
PACKAGES="asl3 asl3-pi-appliance asl3-tts asl3-update-nodelist allmon3 asl-apt-repos allstarvcr libsox-fmt-mp3
  openssh-server network-manager sudo avahi-daemon curl ca-certificates wpasupplicant wireless-regdb
  locales console-setup keyboard-configuration bash-completion nano less man-db rsync
  unattended-upgrades apt-listchanges
  firmware-realtek firmware-misc-nonfree firmware-iwlwifi firmware-atheros firmware-brcm80211 firmware-bnx2 firmware-bnx2x"
# Network firmware, always: Debian's installer only copies firmware a driver asked for during the
# install, and with the network left off (offline install) a Realtek card never asks; it then has no
# link after the first boot (seen on a Gateway SX2801). About 46 MB.

say() { echo "==> $*"; }
die() { echo "build-usb: $*" >&2; exit 1; }
for c in curl gpg apt-get apt-ftparchive dpkg-deb 7z openssl git; do command -v "$c" >/dev/null || die "missing $c"; done
"$XORRISO" -version >/dev/null 2>&1 || die "xorriso not found (set XORRISO=...)"

# ---------------------------------------------------------------- 1. Debian installer image
mkdir -p "$WORK/cache"
cd "$WORK/cache"
if [[ ! -f $DEB_ISO.ok ]]; then
  say "downloading $DEB_ISO"
  curl -fsSL -o SHA256SUMS "$DEB_URL/SHA256SUMS" -o SHA256SUMS.sign "$DEB_URL/SHA256SUMS.sign"
  curl -fSL -C - -o "$DEB_ISO" "$DEB_URL/$DEB_ISO"
  gh=$(mktemp -d)
  GNUPGHOME=$gh gpg -q --keyserver hkps://keyring.debian.org --recv-keys "$DEBIAN_CD_KEY"
  GNUPGHOME=$gh gpg -q --status-fd 1 --verify SHA256SUMS.sign SHA256SUMS 2>/dev/null | grep -q "VALIDSIG $DEBIAN_CD_KEY" || die "SHA256SUMS signature check failed"
  rm -rf "$gh"
  grep " $DEB_ISO\$" SHA256SUMS | sha256sum -c --quiet || die "$DEB_ISO checksum mismatch"
  touch "$DEB_ISO.ok"
fi
ISO=$WORK/cache/$DEB_ISO

# ---------------------------------------------------------------- 2. package pool
# apt in a private folder, with an empty package database: it downloads the complete set (a little
# more than the installed base system needs, which is harmless).
A=$WORK/apt
say "collecting packages"
rm -rf "$A"
mkdir -p "$A"/{etc/apt/sources.list.d,etc/apt/apt.conf.d,etc/apt/trusted.gpg.d,etc/apt/preferences.d,var/lib/apt/lists/partial,var/cache/apt/archives/partial,var/lib/dpkg,keys}
touch "$A/var/lib/dpkg/status"
# Debian's keyring from the (verified) installer image; AllStarLink's from its repository package
# (over https from repo.allstarlink.org); allstarVCR's from this repository.
kr=$(7z l "$ISO" | grep -o 'pool/main/d/debian-archive-keyring/debian-archive-keyring_[^ ]*_all\.deb' | head -n 1)
[[ -n "$kr" ]] || die "no debian-archive-keyring in $DEB_ISO"
7z e -y -o"$A/keys" "$ISO" "$kr" >/dev/null
dpkg-deb -x "$A/keys/$(basename "$kr")" "$A/keys/debian"
curl -fsSL -o "$A/keys/asl.deb" "$ASL_REPOS_DEB"
dpkg-deb -x "$A/keys/asl.deb" "$A/keys/asl"
DK=$A/keys/debian/usr/share/keyrings/debian-archive-keyring.gpg
AK=$A/keys/asl/etc/apt/keyrings/allstarlink.gpg
VK=$REPO/packaging/allstarvcr-archive-keyring.gpg
cat >"$A/etc/apt/sources.list" <<EOF
deb [signed-by=$DK] https://deb.debian.org/debian bookworm main non-free-firmware
deb [signed-by=$DK] https://deb.debian.org/debian bookworm-updates main non-free-firmware
deb [signed-by=$DK] https://deb.debian.org/debian-security bookworm-security main non-free-firmware
deb [signed-by=$AK] https://repo.allstarlink.org/public bookworm main
deb [signed-by=$VK] https://apt.allstarvcr.com stable main
EOF
cat >"$A/apt.conf" <<EOF
Dir "$A/";
Dir::State::status "$A/var/lib/dpkg/status";
APT::Architecture "amd64";
APT::Architectures { "amd64"; };
APT::Install-Recommends "true";
Debug::NoLocking "true";
EOF
export APT_CONFIG=$A/apt.conf
apt-get -q update >/dev/null
# shellcheck disable=SC2086
apt-get -q -y --download-only install $PACKAGES >"$WORK/apt-download.log" 2>&1 || { tail -n 20 "$WORK/apt-download.log"; die "package download failed"; }
unset APT_CONFIG

# ---------------------------------------------------------------- 3. what goes on the drive
S=$WORK/stage
rm -rf "$S"
mkdir -p "$S/allstarvcr/pool" "$S/allstarvcr/src" "$S/allstarvcr/node" "$S/isolinux" "$S/boot/grub"
# allstarVCR runs on the official Node.js 22 build, which its install script normally downloads;
# it goes on the drive too (checked against nodejs.org's SHA-256 list), so no internet is needed.
say "adding Node.js"
nbase=https://nodejs.org/dist/latest-v22.x
curl -fsSL -o "$S/allstarvcr/node/SHASUMS256.txt" "$nbase/SHASUMS256.txt"
nfile=$(grep -oE 'node-v[0-9.]+-linux-x64\.tar\.xz' "$S/allstarvcr/node/SHASUMS256.txt" | head -n 1)
[[ -n "$nfile" ]] || die "no Node.js linux-x64 build listed"
curl -fsSL -o "$S/allstarvcr/node/$nfile" "$nbase/$nfile"
(cd "$S/allstarvcr/node" && grep " $nfile\$" SHASUMS256.txt | sha256sum -c --quiet) || die "Node.js checksum mismatch"
echo "$nfile" >"$S/allstarvcr/node/FILE"
cp "$A"/var/cache/apt/archives/*.deb "$S/allstarvcr/pool/"
(cd "$S/allstarvcr/pool" && apt-ftparchive packages . >Packages && gzip -9k Packages)
echo $PACKAGES | tr -s ' \n' ' ' >"$S/allstarvcr/packages.txt"
git -C "$REPO" archive --format=tar HEAD | tar -x -C "$S/allstarvcr/src" --exclude='windows' --exclude='tools/usb' --exclude='frontend/node_modules'
cp "$HERE/pick-disk.sh" "$HERE/late.sh" "$HERE/templates" "$S/allstarvcr/"
cp "$REPO/deploy/allstarvcr-firstboot.service" "$S/allstarvcr/"
# Node settings slot, filled in by the Windows Node Builder (or configure-image.py) on a COPY of this
# image before it is written, so a drive can set up a node with no screen or keyboard. Exactly 64 KiB;
# empty, it starts with a marker that is unique to this build (the tools find it, check that it occurs
# once in the image, and overwrite the 64 KiB from there). Filled, it starts with
# "#ALLSTARVCR-SETTINGS v1" and holds the Node Builder's KEY='value' lines (see README.md).
SLOT_ID=$(openssl rand -hex 16)
python3 - "$S/allstarvcr/node-settings.txt" "$SLOT_ID" <<'PY'
import sys
path, sid = sys.argv[1], sys.argv[2]
head = ("#allstarvcr-empty-settings-slot:" + sid + "#\n").encode()
body = head + b"\n" * (65536 - len(head))
open(path, "wb").write(body)
PY
# The user's password is random and unknown; the first-boot setup screen sets the real one.
hash=$(openssl passwd -6 "$(openssl rand -base64 33)")
sed "s|@PASSWORD_HASH@|$hash|" "$HERE/preseed.cfg.in" >"$S/allstarvcr/preseed.cfg"
avcr=$(dpkg-deb -f "$(ls "$S"/allstarvcr/pool/allstarvcr_*.deb | sort -V | tail -n 1)" Version)
asl=$(dpkg-deb -f "$(ls "$S"/allstarvcr/pool/asl3_*.deb | sort -V | tail -n 1)" Version)
{
  echo "allstarVCR USB installer"
  echo "built: $(date -u +%FT%TZ)"
  echo "source: $(git -C "$REPO" describe --always --dirty)"
  echo "debian: $DEB_VER"
  echo "asl3: $asl"
  echo "allstarvcr: $avcr"
  echo "packages: $(ls "$S"/allstarvcr/pool/*.deb | wc -l)"
  echo "node: $nfile"
} >"$S/allstarvcr/build-info.txt"

# ---------------------------------------------------------------- 4. boot menus
# The first entry installs allstarVCR. Neither menu starts anything by itself (no timeout), and the
# installer asks before it erases the disk, unless the Node Builder made an "install without asking"
# drive (countdown spots and AVPC_UNATTENDED below).
BOOTARGS="auto=true priority=critical netcfg/enable=false preseed/file=/cdrom/allstarvcr/preseed.cfg debian-installer/locale=en_US.UTF-8 keyboard-configuration/xkb-keymap=us netcfg/get_hostname=allstarvcr netcfg/get_domain="
cd "$WORK"
7z e -y -o"$WORK/orig" "$ISO" isolinux/isolinux.cfg isolinux/menu.cfg isolinux/gtk.cfg isolinux/spkgtk.cfg boot/grub/grub.cfg boot/grub/theme/1 >/dev/null
# Countdown spots: as built, both menus wait for a key forever. For an "install without asking" drive the
# Node Builder changes these same-length texts on its copy of the image: the BIOS menu's "timeout 0000"
# to "timeout 0100" (tenths of a second) and GRUB's "set timeout=-1" to "set timeout=10" (seconds).
# After installing, late.sh points them at "Boot from this computer's disk" instead ("ontimeout avcrdisk",
# GRUB "set default=1"), so a drive left in the PC no longer stops it from starting.
sed -e 's/^timeout 0$/# allstarvcr-autostart-isolinux\ntimeout 0000\nontimeout avcrinst/' "$WORK/orig/isolinux.cfg" >"$S/isolinux/isolinux.cfg"
grep -q '^timeout 0000$' "$S/isolinux/isolinux.cfg" || die "could not add the BIOS countdown spot"
# Debian's BIOS menu starts the speech-synthesis installer after 30 seconds without a key. On this
# drive nothing starts by itself (the speech entry stays in the menu).
sed -e '/^# timeout to speech/d' -e '/^timeout /d' -e '/^ontimeout /d' -e '/^menu autoboot /d' "$WORK/orig/spkgtk.cfg" >"$S/isolinux/spkgtk.cfg"
grep -q '^timeout' "$S/isolinux/spkgtk.cfg" && die "could not remove the speech-install timeout"
# "Boot from this computer's disk" (localboot -1: on to the next boot device): when the install has
# finished, a drive left in the PC switches its countdown to this entry (late.sh).
cat >"$S/isolinux/allstarvcr.cfg" <<EOF
default avcrinst
label avcrinst
	menu label ^Install allstarVCR node (erases the disk)
	menu default
	kernel /install.amd/vmlinuz
	append vga=788 initrd=/install.amd/initrd.gz $BOOTARGS --- quiet
label avcrdisk
	menu label Boot from this computer's ^disk
	localboot -1
EOF
sed -e '/^default installgui/d' -e '/menu default/d' "$WORK/orig/gtk.cfg" >"$S/isolinux/gtk.cfg"
sed -e 's/^menu title .*/menu title allstarVCR node installer (Debian 12)/' -e 's/^include gtk.cfg/include allstarvcr.cfg\ninclude gtk.cfg/' "$WORK/orig/menu.cfg" >"$S/isolinux/menu.cfg"
awk -v args="$BOOTARGS" '
  /^menuentry --hotkey=g .Graphical install./ && !done {
    print "menuentry --hotkey=v \"Install allstarVCR node (erases the disk)\" {"
    print "    set background_color=black"
    print "    linux    /install.amd/vmlinuz vga=788 " args " --- quiet"
    print "    initrd   /install.amd/initrd.gz"
    print "}"
    # Start the installed Debian\047s own boot loader (on the internal disk; the drive has none at these
    # paths). Only if it can\047t be found, hand back to the firmware ("exit"): some firmware then
    # opens its setup screen instead of trying the next disk.
    print "menuentry --hotkey=d \"Boot from this computer\047s disk\" {"
    print "    if search --no-floppy --file --set=root /EFI/debian/shimx64.efi; then"
    print "        chainloader /EFI/debian/shimx64.efi"
    print "    elif search --no-floppy --file --set=root /EFI/debian/grubx64.efi; then"
    print "        chainloader /EFI/debian/grubx64.efi"
    print "    else"
    print "        exit"
    print "    fi"
    print "}"
    done = 1
  }
  { print }
' "$WORK/orig/grub.cfg" | awk 'NR == 1 { print "set default=0"; print "set timeout=-1 # allstarvcr-autostart-grub" } { print }' >"$S/boot/grub/grub.cfg"
grep -q 'Install allstarVCR node' "$S/boot/grub/grub.cfg" || die "could not add the GRUB menu entry"
# A countdown people can see (only while one runs: an "install without asking" drive, or a drive left in
# the PC after installing). Debian's BIOS menu puts its countdown row under the menu box, and its GRUB
# theme has no countdown at all.
cat >>"$S/isolinux/menu.cfg" <<'MENU'
menu timeoutrow 20
menu color timeout_msg * #ffffffff #00000000 none
menu color timeout * #ffffffff #00000000 none
menu autoboot Starting in # second{,s}. Press any key to stop.
MENU
mkdir -p "$S/boot/grub/theme"
cat "$WORK/orig/1" - >"$S/boot/grub/theme/1" <<'THEME'

+ label {
  id = "__timeout__"
  top = 100%-100
  left = 10%
  width = 80%
  align = "center"
  font = "Sans Regular 12"
  color = "white"
  text = "Starting in %d seconds. Press any key to stop."
}
THEME
grep -q '__timeout__' "$S/boot/grub/theme/1" || die "could not add the GRUB countdown"
grep -q 'include allstarvcr.cfg' "$S/isolinux/menu.cfg" || die "could not add the BIOS menu entry"

# ---------------------------------------------------------------- 5. the image
OUT=$WORK/allstarvcr-pc-installer-$avcr.iso
say "writing $(basename "$OUT")"
rm -f "$OUT"
"$XORRISO" -indev "$ISO" -outdev "$OUT" \
  -map "$S/allstarvcr" /allstarvcr \
  -map "$S/isolinux/allstarvcr.cfg" /isolinux/allstarvcr.cfg \
  -map "$S/isolinux/gtk.cfg" /isolinux/gtk.cfg \
  -map "$S/isolinux/isolinux.cfg" /isolinux/isolinux.cfg \
  -map "$S/isolinux/menu.cfg" /isolinux/menu.cfg \
  -map "$S/isolinux/spkgtk.cfg" /isolinux/spkgtk.cfg \
  -map "$S/boot/grub/grub.cfg" /boot/grub/grub.cfg \
  -map "$S/boot/grub/theme/1" /boot/grub/theme/1 \
  -boot_image any replay 2>&1 | grep -E 'FAILURE|SORRY|WARNING|Writing to' || true
[[ -s "$OUT" ]] || die "xorriso did not write the image"
# Each spot the Node Builder patches must be in the image exactly once.
python3 "$HERE/configure-image.py" --check "$OUT" || die "the settings slot or countdown spots are not usable"
(cd "$WORK" && sha256sum "$(basename "$OUT")" >"$(basename "$OUT").sha256")
# What the Windows Node Builder reads to download it (https://allstarvcr.com/download/pc-installer.json)
python3 - "$OUT" "$avcr" >"$WORK/pc-installer.json" <<'PY'
import hashlib, json, os, sys, time
path, ver = sys.argv[1], sys.argv[2]
h = hashlib.sha256()
with open(path, "rb") as f:
    for b in iter(lambda: f.read(1 << 20), b""):
        h.update(b)
name = os.path.basename(path)
print(json.dumps({"name": f"allstarVCR PC installer {ver}", "version": ver,
                  "url": f"https://allstarvcr.com/download/{name}", "sha256": h.hexdigest(),
                  "size": os.path.getsize(path), "released": time.strftime("%Y-%m-%d")}, indent=2))
PY
say "done: $OUT ($(du -h "$OUT" | cut -f1)); allstarVCR $avcr, ASL3 $asl, Debian $DEB_VER"
cat "$WORK/$(basename "$OUT").sha256"
