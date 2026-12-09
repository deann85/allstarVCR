#!/bin/sh
# Runs inside the Debian installer before partitioning: chooses the disk to install to (never the USB
# drive it booted from: the first internal, non-removable, non-USB disk of 8 GB or more), then asks
# the person at the keyboard to confirm erasing it, naming its model and size. No (the default)
# turns the computer off with nothing changed; so does finding no suitable disk.
. /usr/share/debconf/confmodule

media=$(mount | awk '$3 == "/cdrom" { print $1; exit }')
mdisk=$(echo "$media" | sed -E 's/p?[0-9]+$//')
case "$media" in /dev/nvme*|/dev/mmcblk*) mdisk=$(echo "$media" | sed -E 's/p[0-9]+$//') ;; esac

pick=""
for d in $(list-devices disk); do
  [ "$d" = "$mdisk" ] && continue
  [ "$d" = "$media" ] && continue
  n=$(basename "$d")
  [ "$(cat /sys/block/$n/removable 2>/dev/null)" = "1" ] && continue
  # Skip USB-attached disks (other sticks or card readers) and tiny devices (< 8 GB).
  readlink -f "/sys/block/$n" | grep -q '/usb[0-9]*/' && continue
  sectors=$(cat /sys/block/$n/size 2>/dev/null || echo 0)
  [ "$sectors" -lt 16777216 ] && continue
  pick=$d
  break
done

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

if [ -n "$pick" ]; then
  # The one question this installer asks (Debian's own "Write the changes to disks?" is skipped in
  # automatic mode): which disk will be erased, with its model and size. The default is No.
  n=$(basename "$pick")
  model=$(cat /sys/block/$n/device/model 2>/dev/null | sed 's/[[:space:]]*$//')
  [ -n "$model" ] || model="disk"
  gb=$(( $(cat /sys/block/$n/size 2>/dev/null || echo 0) / 2097152 ))
  if [ $unattended = 1 ]; then
    logger -t allstarvcr "installing to $pick ($model, $gb GB) without asking (Node Builder: install without asking)"
    wipe_disk "$pick"
    db_set partman-auto/disk "$pick"
    db_fset partman-auto/disk seen true
    exit 0
  fi
  db_subst allstarvcr/confirm-erase DISK "$pick"
  db_subst allstarvcr/confirm-erase MODEL "$model"
  db_subst allstarvcr/confirm-erase SIZE "$gb GB"
  db_fset allstarvcr/confirm-erase seen false
  db_input critical allstarvcr/confirm-erase || true
  db_go || true
  db_get allstarvcr/confirm-erase
  if [ "$RET" != true ]; then
    logger -t allstarvcr "erase of $pick declined: powering off"
    db_fset allstarvcr/cancelled seen false
    db_input critical allstarvcr/cancelled || true
    db_go || true
    poweroff -f
    exit 1
  fi
  logger -t allstarvcr "installing to $pick ($model, $gb GB; boot media: ${media:-unknown})"
  wipe_disk "$pick"
  db_set partman-auto/disk "$pick"
  db_fset partman-auto/disk seen true
else
  logger -t allstarvcr "no internal disk found automatically; nothing changed"
  [ $unattended = 1 ] && poweroff -f
  db_fset allstarvcr/no-disk seen false
  db_input critical allstarvcr/no-disk || true
  db_go || true
  poweroff -f
  exit 1
fi
exit 0
