#!/bin/sh
# Runs inside the Debian installer before partitioning: chooses the disk to install to (never the USB
# drive it booted from: the first internal, non-USB disk of 8 GB or more, preferring one that isn't on a
# hot-plug port), then asks
# the person at the keyboard to confirm erasing it, naming its model and size. It never turns the
# computer off by itself: "No", Go Back, or finding no suitable disk lead to a screen that lists the
# disks it can see and offers "Ask again", "Choose a disk" and "Turn the computer off".
. /usr/share/debconf/confmodule

media=$(mount | awk '$3 == "/cdrom" { print $1; exit }')
mdisk=$(echo "$media" | sed -E 's/p?[0-9]+$//')
case "$media" in /dev/nvme*|/dev/mmcblk*) mdisk=$(echo "$media" | sed -E 's/p[0-9]+$//') ;; esac

# scan: sets pick (the automatic choice), others ("dev|label" lines for every other disk that isn't
# the boot drive, for the manual list) and log lines explaining each skip.
scan() {
  pick=""; pick_hot=""; others=""
  for d in $(list-devices disk); do
    [ "$d" = "$mdisk" ] && continue
    [ "$d" = "$media" ] && continue
    n=$(basename "$d")
    sectors=$(cat /sys/block/$n/size 2>/dev/null || echo 0)
    gb=$(( sectors / 2097152 ))
    model=$(cat /sys/block/$n/device/model 2>/dev/null | sed 's/[[:space:]]*$//' | tr ',' ' ')
    [ -n "$model" ] || model="disk"
    note=""; hot=""
    sys=$(readlink -f "/sys/block/$n")
    # USB-attached disks (other sticks or card readers) and tiny devices (< 8 GB) aren't picked automatically.
    if echo "$sys" | grep -q '/usb[0-9]*/'; then
      note="USB"
    elif [ "$(cat /sys/block/$n/removable 2>/dev/null)" = "1" ]; then
      # A SATA or NVMe disk marked removable is an internal disk on a port the BIOS calls hot-plug or
      # external (Linux then flags whatever is on it as removable; a Crucial BX500 SSD on such a PC
      # was skipped and no disk was found). Picked, but only when there is no ordinary internal disk.
      # Other removable devices (SD card readers and the like) are not.
      if echo "$sys" | grep -qE '/ata[0-9]+/|/nvme'; then hot=1; else note="removable"; fi
    fi
    [ -z "$note" ] && [ "$sectors" -lt 16777216 ] && note="under 8 GB"
    [ "$sectors" -lt 2097152 ] && { logger -t allstarvcr "skipping $d: under 1 GB"; continue; }
    if [ -n "$note" ]; then
      logger -t allstarvcr "not picking $d automatically: $note"
    elif [ -n "$hot" ]; then
      logger -t allstarvcr "$d is on a hot-plug SATA/NVMe port (marked removable); picked only if no other internal disk"
      [ -z "$pick_hot" ] && pick_hot=$d
    elif [ -z "$pick" ]; then
      pick=$d
    fi
    label="$d - $model - $gb GB${note:+ ($note)}"
    others="$others$d|$label
"
  done
  [ -z "$pick" ] && pick=$pick_hot
}

debconf-loadtemplate allstarvcr /cdrom/allstarvcr/templates

# Clears what an earlier system left on the chosen disk, after the erase is confirmed (or for "install
# without asking"). The Debian installer can't take apart everything it finds: Proxmox's LVM thin
# pools and ZFS, for example, make writing the new partitions fail. So: stop LVM and RAID, then zero
# the first and last 4 MB of every old partition (LVM, RAID, ZFS and file system labels live there; a
# new partition at the same place would otherwise bring an old label back) and of the whole disk
# (both copies of the partition table). Never touches the drive this installer runs from.
wipe_disk() {
  d=$1; n=$(basename "$d")
  [ -b "$d" ] && [ "$d" != "$mdisk" ] || return 0
  logger -t allstarvcr "clearing old partitions, LVM, RAID and ZFS labels on $d"
  # The installer may already be using parts of the old disk: its firmware search mounts old
  # partitions on /media (an old EFI or root partition, say) and old swap can be on. Zeroing a
  # partition that is still mounted leaves the kernel holding the old file system, so partitioning
  # fails ("efi file system creation ... failed") or the install hangs later. Let go of all of it first.
  for m in $(awk -v d="$d" '$1 == d || $1 ~ ("^" d "p?[0-9]+$") { print $2 }' /proc/mounts | sort -r); do
    umount "$m" 2>/dev/null || umount -l "$m" 2>/dev/null || true
    logger -t allstarvcr "unmounted $m (on $d)"
  done
  for s in $(awk -v d="$d" '$1 == d || $1 ~ ("^" d "p?[0-9]+$") { print $1 }' /proc/swaps); do
    swapoff "$s" 2>/dev/null || true
    logger -t allstarvcr "swap off on $s"
  done
  if command -v vgchange >/dev/null; then vgchange -an >/dev/null 2>&1 || true
  elif command -v lvm >/dev/null; then lvm vgchange -an >/dev/null 2>&1 || true; fi
  command -v mdadm >/dev/null && { mdadm --stop --scan >/dev/null 2>&1 || true; }
  command -v dmsetup >/dev/null && { dmsetup remove_all >/dev/null 2>&1 || true; }
  # start/size are in 512-byte sectors; 8192 sectors = 4 MB
  for p in /sys/block/$n/$n*; do
    [ -r "$p/start" ] && [ -r "$p/size" ] || continue
    st=$(cat "$p/start"); sz=$(cat "$p/size")
    dd if=/dev/zero of="$d" bs=512 seek="$st" count=8192 conv=notrunc 2>/dev/null || true
    [ "$sz" -gt 8192 ] && { dd if=/dev/zero of="$d" bs=512 seek=$((st + sz - 8192)) count=8192 conv=notrunc 2>/dev/null || true; }
  done
  total=$(cat /sys/block/$n/size 2>/dev/null || echo 0)
  dd if=/dev/zero of="$d" bs=512 count=8192 conv=notrunc 2>/dev/null || true
  [ "$total" -gt 16384 ] && { dd if=/dev/zero of="$d" bs=512 seek=$((total - 8192)) count=8192 conv=notrunc 2>/dev/null || true; }
  sync
  command -v blockdev >/dev/null && { blockdev --rereadpt "$d" >/dev/null 2>&1 || true; }
  return 0
}

# A drive made by the Node Builder with "Install without asking" (for a computer with no screen or
# keyboard) skips the question below. Only a filled-in settings slot can say so.
SET=/cdrom/allstarvcr/node-settings.txt
unattended=0
if [ "$(head -n 1 $SET 2>/dev/null)" = "#ALLSTARVCR-SETTINGS v1" ] && grep -qx "AVPC_UNATTENDED='1'" $SET; then
  unattended=1
fi

# storage_hint: when no disk shows up, say why, from the PCI class of the storage controllers
# (/sys/bus/pci/devices/*/class): 0x0104xx RAID (Intel RST/VMD on PCs, PERC/Smart Array/MegaRAID
# on servers), 0x0106xx SATA (AHCI), 0x0107xx SAS, 0x0108xx NVMe. Sets HINT (one paragraph).
storage_hint() {
  raid_intel=""; raid_other=""; sata=""; nvme=""; sas=""
  for p in /sys/bus/pci/devices/*; do
    c=$(cat "$p/class" 2>/dev/null); v=$(cat "$p/vendor" 2>/dev/null)
    drv=$(basename "$(readlink "$p/driver" 2>/dev/null)" 2>/dev/null)
    case "$c" in
      0x0104*) if [ "$v" = 0x8086 ]; then raid_intel="$raid_intel $(basename $p)${drv:+($drv)}"; else raid_other="$raid_other $(basename $p)${drv:+($drv)}"; fi ;;
      0x0106*) sata="$sata $(basename $p)" ;;
      0x0107*) sas="$sas $(basename $p)" ;;
      0x0108*) nvme="$nvme $(basename $p)" ;;
    esac
  done
  logger -t allstarvcr "storage controllers: intel-raid:${raid_intel:- none} other-raid:${raid_other:- none} sata:${sata:- none} sas:${sas:- none} nvme:${nvme:- none}"
  if [ -n "$raid_intel" ]; then
    HINT="This PC's storage is set to RAID / Intel RST / Optane (or Intel VMD), which hides its disk from this installer. Fix: switch the PC off, start it into the BIOS/UEFI setup (usually F2, Del or F10), and set the SATA / Storage mode to AHCI (on newer Intel PCs: turn off \"VMD controller\"). Save, then start this installer again. Windows on that disk won't start after the change, but it is erased anyway."
  elif [ -n "$raid_other" ]; then
    HINT="This computer has a RAID card (for example Dell PERC, HP Smart Array or LSI MegaRAID) and it isn't showing any disk. Fix: during start-up open the card's own setup (often Ctrl+R, Ctrl+H or F8) and either create a virtual disk or set the card to HBA / JBOD / non-RAID mode, then start this installer again."
  elif [ -n "$sata$nvme$sas" ]; then
    HINT="The PC's disk controller was found but no disk is attached to it. Check that the PC's setup screen (BIOS/UEFI) lists the disk; if it doesn't, the disk may be unplugged, loose or failed (reseat the cable or the M.2 drive). If it is listed, set the SATA / Storage mode to AHCI and try again."
  else
    HINT="No disk controller was found in this PC. Check the BIOS/UEFI setup: the SATA or NVMe controller may be turned off, or set to RAID / Intel RST (set it to AHCI)."
  fi
}

# confirm DISK: asks the erase question for DISK; 0 = yes.
confirm() {
  n=$(basename "$1")
  model=$(cat /sys/block/$n/device/model 2>/dev/null | sed 's/[[:space:]]*$//')
  [ -n "$model" ] || model="disk"
  gb=$(( $(cat /sys/block/$n/size 2>/dev/null || echo 0) / 2097152 ))
  db_subst allstarvcr/confirm-erase DISK "$1"
  db_subst allstarvcr/confirm-erase MODEL "$model"
  db_subst allstarvcr/confirm-erase SIZE "$gb GB"
  db_set allstarvcr/confirm-erase false
  db_fset allstarvcr/confirm-erase seen false
  db_input critical allstarvcr/confirm-erase || true
  db_go || return 1
  db_get allstarvcr/confirm-erase
  [ "$RET" = true ]
}

use() {
  logger -t allstarvcr "installing to $1 (boot media: ${media:-unknown})"
  wipe_disk "$1"
  db_set partman-auto/disk "$1"
  db_fset partman-auto/disk seen true
  exit 0
}

off() {
  logger -t allstarvcr "turning off at the person's request; nothing changed"
  db_fset allstarvcr/off-now seen false
  db_input critical allstarvcr/off-now || true
  db_go || true
  poweroff -f
  exit 1
}

# choose WHY: lists every disk found (not the boot drive) to pick from by hand, plus "Look again"
# and "Turn the computer off". Sets CHOSEN to the device, or "again" / "off".
choose() {
  scan
  choices=""
  oldifs=$IFS; IFS='
'
  for line in $others; do
    choices="$choices${choices:+, }${line#*|}"
  done
  IFS=$oldifs
  [ -n "$choices" ] || choices="(no other disks found)"
  choices="$choices, Look for disks again, Turn the computer off"
  db_subst allstarvcr/choose-disk WHY "$1"
  db_subst allstarvcr/choose-disk CHOICES "$choices"
  db_set allstarvcr/choose-disk "Look for disks again"
  db_fset allstarvcr/choose-disk seen false
  db_input critical allstarvcr/choose-disk || true
  CHOSEN=again
  db_go || return 0
  db_get allstarvcr/choose-disk
  case "$RET" in
    "Turn the computer off") CHOSEN=off ;;
    /dev/*) CHOSEN="${RET%% - *}" ;;
  esac
}

scan
if [ -z "$pick" ]; then
  # Some disks (NVMe behind a slow controller, USB-to-SATA bridges) show up late: look again for up to 30 s.
  for i in 1 2 3 4 5 6; do sleep 5; scan; [ -n "$pick" ] && break; done
fi

if [ -n "$pick" ] && [ $unattended = 1 ]; then
  logger -t allstarvcr "installing to $pick without asking (Node Builder: install without asking)"
  use "$pick"
fi
[ -z "$pick" ] && logger -t allstarvcr "no internal disk found automatically: $(echo "$others" | tr '\n' ';')"

target=$pick
nodisk_why() {
  if [ -z "$others" ]; then storage_hint; why="No disk was found. $HINT"
  else why="No internal disk was found automatically. If the PC's own disk isn't in this list: $(storage_hint; echo "$HINT")"; fi
}
nodisk_why
while :; do
  if [ -n "$target" ]; then
    if confirm "$target"; then use "$target"; fi
    logger -t allstarvcr "erase of $target declined; nothing changed"
    db_subst allstarvcr/next-step CHOICES "Ask again about $target, Choose a different disk, Turn the computer off"
    db_set allstarvcr/next-step "Ask again about $target"
    db_fset allstarvcr/next-step seen false
    db_input critical allstarvcr/next-step || true
    db_go || true
    db_get allstarvcr/next-step
    case "$RET" in
      "Turn the computer off") off ;;
      "Choose a different disk") target=""; why="Choose the disk to install on." ;;
      *) : ;;
    esac
    continue
  fi
  choose "$why"
  case "$CHOSEN" in
    off) off ;;
    again) scan; target=$pick; nodisk_why ;;
    /dev/*) target=$CHOSEN ;;
  esac
done
