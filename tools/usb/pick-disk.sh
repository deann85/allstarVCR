#!/bin/sh
# Runs inside the Debian installer before partitioning: chooses the disk to install to (never the USB
# drive it booted from: the first internal, non-removable, non-USB disk of 8 GB or more), then asks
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
  pick=""; others=""
  for d in $(list-devices disk); do
    [ "$d" = "$mdisk" ] && continue
    [ "$d" = "$media" ] && continue
    n=$(basename "$d")
    sectors=$(cat /sys/block/$n/size 2>/dev/null || echo 0)
    gb=$(( sectors / 2097152 ))
    model=$(cat /sys/block/$n/device/model 2>/dev/null | sed 's/[[:space:]]*$//' | tr ',' ' ')
    [ -n "$model" ] || model="disk"
    note=""
    [ "$(cat /sys/block/$n/removable 2>/dev/null)" = "1" ] && note="removable"
    # USB-attached disks (other sticks or card readers) and tiny devices (< 8 GB) aren't picked automatically.
    readlink -f "/sys/block/$n" | grep -q '/usb[0-9]*/' && note="USB"
    [ -z "$note" ] && [ "$sectors" -lt 16777216 ] && note="under 8 GB"
    [ "$sectors" -lt 2097152 ] && { logger -t allstarvcr "skipping $d: under 1 GB"; continue; }
    if [ -z "$note" ] && [ -z "$pick" ]; then
      pick=$d
    else
      [ -n "$note" ] && logger -t allstarvcr "not picking $d automatically: $note"
    fi
    label="$d - $model - $gb GB${note:+ ($note)}"
    others="$others$d|$label
"
  done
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
why="No internal disk was found automatically."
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
    again) why="No internal disk was found automatically."; scan; target=$pick ;;
    /dev/*) target=$CHOSEN ;;
  esac
done
