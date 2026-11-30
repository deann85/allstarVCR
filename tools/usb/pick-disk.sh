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
