#!/bin/sh
# Runs inside the Debian installer before partitioning: chooses the disk to install to, so the
# installer never asks (and never picks the USB drive it booted from). Picks the first internal disk
# that isn't the boot media and isn't removable. If it can't decide, it leaves the choice to the
# installer's own question. The installer still asks "Write the changes to disks?" before erasing.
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

if [ -n "$pick" ]; then
  logger -t allstarvcr "installing to $pick (boot media: ${media:-unknown})"
  db_set partman-auto/disk "$pick"
  db_fset partman-auto/disk seen true
else
  logger -t allstarvcr "no internal disk found automatically; the installer will ask"
fi
exit 0
