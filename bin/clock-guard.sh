#!/usr/bin/env bash
# Keeps the clock right when network time can't: run as root at boot and every hour by
# <service>-clock.timer (installed by install.sh). A computer with a flat clock battery starts with a
# date months off; if its network also blocks network time (NTP, UDP 123), it never corrects, and
# everything over https fails ("certificate not yet valid"): AllStarLink registration, updates.
#
# Does nothing while network time is synchronized. Otherwise reads the time from a web server's Date
# header (https first; plain http when https fails, which a wrong clock causes) and sets the clock
# when it is more than 2 minutes off. Usage: clock-guard.sh [--print] (--print: say, don't set).
set -uo pipefail
PRINT=${1:-}
LIMIT=120
SOURCES=(https://apt.allstarvcr.com/latest.json http://apt.allstarvcr.com/latest.json http://repo.allstarlink.org/ http://deb.debian.org/)

synced=$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo no)
if [[ "$synced" == yes && "$PRINT" != --print ]]; then exit 0; fi

server=0 from=""
for u in "${SOURCES[@]}"; do
  d=$(curl -sI --max-time 10 "$u" 2>/dev/null | tr -d '\r' | sed -n 's/^[Dd]ate: //p' | head -n1)
  [[ -n "$d" ]] || continue
  server=$(date -u -d "$d" +%s 2>/dev/null || echo 0)
  (( server > 1700000000 )) && { from=${u#*://}; from=${from%%/*}; break; }
  server=0
done
(( server > 0 )) || { echo "clock-guard: no web server answered; can't check the clock"; exit 0; }

off=$(( $(date -u +%s) - server ))
abs=$(( off < 0 ? -off : off ))
if (( abs <= LIMIT )); then
  [[ "$PRINT" == --print ]] && echo "clock-guard: clock is right (${off} s against $from; network time synchronized: $synced)"
  exit 0
fi
if (( abs >= 7200 )); then amount="$(( (abs + 1800) / 3600 )) hours"; else amount="$(( (abs + 30) / 60 )) min"; fi
dir=$( (( off < 0 )) && echo slow || echo fast )
if [[ "$PRINT" == --print ]]; then echo "clock-guard: clock is $amount $dir (against $from); would set it"; exit 0; fi
date -u -s "@$server" >/dev/null 2>&1 || { echo "clock-guard: could not set the clock"; exit 1; }
hwclock --systohc --utc >/dev/null 2>&1 || true
echo "clock-guard: clock was $amount $dir; set from $from (network time synchronized: $synced)"
