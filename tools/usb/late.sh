#!/bin/sh
# Runs inside the Debian installer at the end (preseed/late_command), with the new system in /target.
# Installs AllStarLink 3 (as on the ASL Raspberry Pi appliance: Cockpit, Allmon3, firewalld, avahi),
# text to speech and allstarVCR from the package pool on the USB drive (no internet needed), points
# apt at the real repositories for later updates, hands the network to NetworkManager, and sets up
# the first-boot setup screen. Log: /var/log/allstarvcr-install.log on the installed system.
M=/cdrom/allstarvcr
T=/target
LOG=$T/var/log/allstarvcr-install.log
STATUS=$T/var/log/allstarvcr-apt-status
# Progress text on the installer's screen (this step takes several minutes). The debconf calls stay
# out here; the work runs in functions whose output goes to the log.
. /usr/share/debconf/confmodule
debconf-loadtemplate allstarvcr $M/templates 2>/dev/null

install_packages() {
set -x
echo "allstarVCR install: $(date)"

# ---- the package pool, read straight from the USB drive
mkdir -p $T/media/allstarvcr-pool
mount --bind $M/pool $T/media/allstarvcr-pool || { mkdir -p $T/media/allstarvcr-pool && cp -a $M/pool/. $T/media/allstarvcr-pool/; }
echo 'deb [trusted=yes] file:/media/allstarvcr-pool ./' >$T/etc/apt/allstarvcr-media.list
APTOPT="-o Dir::Etc::SourceList=/etc/apt/allstarvcr-media.list -o Dir::Etc::SourceParts=- -o APT::Get::List-Cleanup=0"
in-target sh -c "apt-get $APTOPT update"
# xz first: the Node.js archive below needs it, and the base system doesn't have it yet.
in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT -y -q install xz-utils"

# ---- Node.js for allstarVCR, from the drive, before the allstarvcr package: its install script
# then finds it in place and doesn't try to download it (there's no internet here)
nfile=$(cat $M/node/FILE)
mkdir -p $T/opt/allstarvcr/node $T/var/tmp
cp $M/node/$nfile $T/var/tmp/$nfile
in-target tar -xJf /var/tmp/$nfile -C /opt/allstarvcr/node --strip-components=1
rm -f $T/var/tmp/$nfile
in-target /opt/allstarvcr/node/bin/node -v

PKGS=$(cat $M/packages.txt)
# APT::Status-Fd writes "pmstatus:<package>:<percent>:<what it's doing>" lines to $STATUS, which
# the loop at the bottom turns into the progress bar and the line under it.
SFD="-o APT::Status-Fd=9"
if ! in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT $SFD -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install $PKGS 9>>/var/log/allstarvcr-apt-status"; then
  # One retry (a package script can fail when run before its dependencies settle).
  echo "pmstatus:retry:0:Retrying the packages that didn't finish" >>$STATUS
  in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT $SFD -y -q -f install 9>>/var/log/allstarvcr-apt-status"
  in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT $SFD -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install $PKGS 9>>/var/log/allstarvcr-apt-status"
fi
in-target sh -c "dpkg-query -W -f='\${Package} \${Version}\n' asl3 asl3-asterisk allstarvcr asl3-tts allmon3 cockpit"
umount $T/media/allstarvcr-pool 2>/dev/null
rm -rf $T/media/allstarvcr-pool $T/etc/apt/allstarvcr-media.list
rm -f $T/var/lib/apt/lists/_media_allstarvcr-pool_*

}

finish_setup() {
set -x
# ---- apt sources for updates: Debian (if the installer had no network it wrote none), AllStarLink
# (asl-apt-repos put its list in place), allstarVCR (signed with the project key)
if ! grep -qs '^deb .*deb.debian.org' $T/etc/apt/sources.list; then
  cat >$T/etc/apt/sources.list <<'SRC'
deb http://deb.debian.org/debian bookworm main non-free-firmware
deb http://deb.debian.org/debian bookworm-updates main non-free-firmware
deb http://security.debian.org/debian-security bookworm-security main non-free-firmware
SRC
fi
# (busybox in the installer has no "install": cp + chmod)
cp $M/src/packaging/allstarvcr-archive-keyring.gpg $T/usr/share/keyrings/allstarvcr-archive-keyring.gpg
cp $M/src/packaging/allstarvcr.sources $T/etc/apt/sources.list.d/allstarvcr.sources
chmod 644 $T/usr/share/keyrings/allstarvcr-archive-keyring.gpg $T/etc/apt/sources.list.d/allstarvcr.sources

# ---- network: NetworkManager runs it (Cockpit shows and changes it, like on the Pi appliance).
# The installer doesn't set up the network (netcfg/enable=false), but if a customized drive does,
# a wired connection moves over to NetworkManager and a Wi-Fi network becomes a NetworkManager
# connection.
IF=$T/etc/network/interfaces
if [ -f $IF ]; then
  ssid=$(sed -n 's/^[[:space:]]*wpa-ssid[[:space:]]*//p' $IF | head -n 1)
  psk=$(sed -n 's/^[[:space:]]*wpa-psk[[:space:]]*//p' $IF | head -n 1)
  wif=$(awk '/^iface/ && $0 !~ / lo / { i=$2 } /wpa-ssid/ { print i; exit }' $IF)
  if [ -n "$ssid" ]; then
    f=$T/etc/NetworkManager/system-connections/wifi.nmconnection
    mkdir -p $(dirname $f)
    {
      echo '[connection]'; echo 'id=wifi'; echo 'type=wifi'; [ -n "$wif" ] && echo "interface-name=$wif"; echo 'autoconnect=true'
      echo '[wifi]'; echo 'mode=infrastructure'; echo "ssid=$ssid"
      if [ -n "$psk" ]; then echo '[wifi-security]'; echo 'key-mgmt=wpa-psk'; echo "psk=$psk"; fi
      echo '[ipv4]'; echo 'method=auto'; echo '[ipv6]'; echo 'method=auto'
    } >$f
    chmod 600 $f
  fi
  cp $IF $T/etc/network/interfaces.installer
  printf '# Network interfaces are managed by NetworkManager (Cockpit -> Networking, or: sudo nmtui).\n# The installer'"'"'s original file: /etc/network/interfaces.installer\nsource /etc/network/interfaces.d/*\n\nauto lo\niface lo inet loopback\n' >$IF
fi

# ---- allstarVCR sources (the first-boot setup and the node configuration scripts use them)
mkdir -p $T/opt/allstarvcr-src
cp -a $M/src/. $T/opt/allstarvcr-src/
cp $M/src/deploy/pc-setup.sh $T/usr/local/sbin/allstarvcr-pc-setup
cp $M/src/deploy/allstarvcr-pc-setup.service $T/etc/systemd/system/allstarvcr-pc-setup.service
chmod 755 $T/usr/local/sbin/allstarvcr-pc-setup
chmod 644 $T/etc/systemd/system/allstarvcr-pc-setup.service
in-target systemctl enable allstarvcr-pc-setup.service
mkdir -p $T/etc/allstarvcr
cp $M/build-info.txt $T/etc/allstarvcr/usb-build-info.txt 2>/dev/null

# ---- settings from the Node Builder (a filled-in settings slot): the node sets itself up at first
# boot with no screen or keyboard, exactly like a Raspberry Pi card (allstarvcr-firstboot.service
# runs deploy/pi-firstboot.sh). Without them, the setup screen asks at first boot instead.
SET=$M/node-settings.txt
if [ "$(head -n 1 $SET)" = "#ALLSTARVCR-SETTINGS v1" ]; then
  set +x # passwords
  echo "applying the Node Builder's settings"
  grep -E "^(FR|AV|AVPC)_[A-Z0-9_]+='([^']|'\\\\'')*'\$" $SET >/tmp/avcr-settings
  . /tmp/avcr-settings
  if [ -n "${FR_HOSTNAME:-}" ]; then
    echo "$FR_HOSTNAME" >$T/etc/hostname
    sed -i "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1\t$FR_HOSTNAME/" $T/etc/hosts
    grep -q '^127\.0\.1\.1' $T/etc/hosts || printf '127.0.1.1\t%s\n' "$FR_HOSTNAME" >>$T/etc/hosts
  fi
  u=allstar
  if [ -n "${FR_USER:-}" ] && [ "$FR_USER" != allstar ]; then
    chroot $T usermod -l "$FR_USER" -d "/home/$FR_USER" -m allstar && chroot $T groupmod -n "$FR_USER" allstar && u=$FR_USER
  fi
  [ -n "${FR_PASSWORD:-}" ] && printf '%s:%s\n' "$u" "$FR_PASSWORD" | chroot $T chpasswd
  if [ -n "${FR_TIMEZONE:-}" ] && [ -f "$T/usr/share/zoneinfo/$FR_TIMEZONE" ]; then
    ln -sf "/usr/share/zoneinfo/$FR_TIMEZONE" $T/etc/localtime
    echo "$FR_TIMEZONE" >$T/etc/timezone
  fi
  if [ -n "${FR_WIFI_SSID:-}" ]; then
    f=$T/etc/NetworkManager/system-connections/wifi.nmconnection
    mkdir -p $(dirname $f)
    {
      echo '[connection]'; echo 'id=wifi'; echo 'type=wifi'; echo 'autoconnect=true'
      echo '[wifi]'; echo 'mode=infrastructure'; echo "ssid=$FR_WIFI_SSID"
      [ "${FR_WIFI_HIDDEN:-0}" = 1 ] && echo 'hidden=true'
      # FR_WIFI_PSK is the pre-hashed 64-hex key the Node Builder makes, never the plain password.
      echo '[wifi-security]'; echo 'key-mgmt=wpa-psk'; echo "psk=$FR_WIFI_PSK"
      echo '[ipv4]'; echo 'method=auto'; echo '[ipv6]'; echo 'method=auto'
    } >$f
    chmod 600 $f
    [ -n "${FR_WIFI_COUNTRY:-}" ] && echo "options cfg80211 ieee80211_regdom=$FR_WIFI_COUNTRY" >$T/etc/modprobe.d/allstarvcr-wifi.conf
  fi
  mkdir -p $T/etc/allstarvcr
  chmod 755 $T/etc/allstarvcr # the dashboard reads tls/ in here later; the settings file below is 600
  (umask 077; { grep '^AV_' /tmp/avcr-settings; echo 'AV_ATTEMPT=0'; } >$T/etc/allstarvcr/firstboot.conf)
  chmod 600 $T/etc/allstarvcr/firstboot.conf
  rm -f /tmp/avcr-settings
  set -x
  cp $M/allstarvcr-firstboot.service $T/etc/systemd/system/allstarvcr-firstboot.service
  chmod 644 $T/etc/systemd/system/allstarvcr-firstboot.service
  in-target systemctl enable allstarvcr-firstboot.service
  in-target systemctl disable allstarvcr-pc-setup.service
  touch $T/etc/allstarvcr/pc-setup.done
fi

# The USB build's own record of what it installed
in-target sh -c 'dpkg -l | grep -c "^ii"'
echo "allstarVCR install finished: $(date)"
}

# ---- on the USB drive itself, when the Node Builder filled in its settings: erase them (passwords)
# and point both menus' countdown at "Boot from this computer's disk", so a PC that still starts from
# the drive (a headless one, say) boots the installed system. Each spot is checked before it is written.
clean_drive() {
  set +x
  SET=$M/node-settings.txt
  [ "$(head -n 1 $SET)" = "#ALLSTARVCR-SETTINGS v1" ] || return 0
  so=$(sed -n "s/^AVPC_SLOT_OFFSET='\([0-9]*\)'$/\1/p" $SET)
  go=$(sed -n "s/^AVPC_GRUB_OFFSET='\([0-9]*\)'$/\1/p" $SET)
  io=$(sed -n "s/^AVPC_ISOLINUX_OFFSET='\([0-9]*\)'$/\1/p" $SET)
  media=$(mount | awk '$3 == "/cdrom" { print $1; exit }')
  dev=$(echo "$media" | sed -E 's/[0-9]+$//')
  case "$media" in /dev/nvme*|/dev/mmcblk*) dev=$(echo "$media" | sed -E 's/p[0-9]+$//') ;; esac
  [ -b "$dev" ] || { echo "drive: no block device for $media"; return 0; }
  at() { dd if=$dev bs=1 skip=$1 count=$2 2>/dev/null; }
  put() { printf '%s' "$2" | dd of=$dev bs=1 seek=$1 conv=notrunc 2>/dev/null; }
  # Both menus: 10-second countdown to "Boot from this computer's disk" (whatever they did before).
  if [ -n "$go" ] && [ "$(at $go 13)" = "set default=0" ]; then
    put $go "set default=1
set timeout=10"
    echo "drive: GRUB now boots the disk after 10 seconds"
  fi
  if [ -n "$io" ] && { [ "$(at $((io + 32)) 12)" = "timeout 0000" ] || [ "$(at $((io + 32)) 12)" = "timeout 0100" ]; }; then
    put $((io + 32)) "timeout 0100
ontimeout avcrdisk"
    echo "drive: BIOS menu now boots the disk after 10 seconds"
  fi
  if [ -n "$so" ] && [ $((so % 2048)) = 0 ] && [ "$(at $so 23)" = "#ALLSTARVCR-SETTINGS v1" ]; then
    dd if=/dev/zero of=$dev bs=2048 seek=$((so / 2048)) count=32 conv=notrunc 2>/dev/null && echo "drive: settings erased"
  fi
  sync
}

# The package step is long (10-20 minutes): run it in the background and show its own progress bar,
# driven by apt's real percentage, with a line under it saying what it's doing right now and for
# how long. If this installer can't open a second bar, the line still updates under the first.
db_progress INFO allstarvcr/progress-install
: >"$STATUS" 2>/dev/null
# Cut the background job off from the installer's debconf pipe (stdin and fd 3, which in-target
# passes on) so it can't take answers meant for this loop; its apt runs noninteractive anyway.
install_packages >>"$LOG" 2>&1 </dev/null 3>/dev/null &
pid=$!
t0=$(date +%s)
db_progress START 0 100 allstarvcr/progress-title
last=""
while kill -0 $pid 2>/dev/null; do
  l=$(grep '^pmstatus:' "$STATUS" 2>/dev/null | tail -n 1)
  pct=$(echo "$l" | cut -d: -f3 | cut -d. -f1)
  what=$(echo "$l" | cut -d: -f4- | sed 's/[[:space:]]*$//')
  [ -n "$what" ] || what="Getting ready"
  mins=$(( ($(date +%s) - t0) / 60 ))
  case "$pct" in ''|*[!0-9]*) pct=0 ;; esac
  [ "$pct" -gt 100 ] && pct=100
  now="$what... ${pct}% ($mins min so far)"
  if [ "$now" != "$last" ]; then
    db_progress SET $pct
    db_subst allstarvcr/progress-now WHAT "$now"
    db_progress INFO allstarvcr/progress-now
    last=$now
  fi
  sleep 2
done
wait $pid
db_progress SET 100
db_progress STOP
echo "package step took $(( ($(date +%s) - t0) / 60 )) min" >>"$LOG"
db_progress INFO allstarvcr/progress-finish
finish_setup >>"$LOG" 2>&1
clean_drive >>"$LOG" 2>&1
exit 0
