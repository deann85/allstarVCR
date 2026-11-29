#!/bin/sh
# Runs inside the Debian installer at the end (preseed/late_command), with the new system in /target.
# Installs AllStarLink 3 (as on the ASL Raspberry Pi appliance: Cockpit, Allmon3, firewalld, avahi),
# text to speech and allstarVCR from the package pool on the USB drive (no internet needed), points
# apt at the real repositories for later updates, hands the network to NetworkManager, and sets up
# the first-boot setup screen. Log: /var/log/allstarvcr-install.log on the installed system.
M=/cdrom/allstarvcr
T=/target
LOG=$T/var/log/allstarvcr-install.log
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
if ! in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install $PKGS"; then
  # One retry (a package script can fail when run before its dependencies settle).
  in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT -y -q -f install"
  in-target sh -c "DEBIAN_FRONTEND=noninteractive apt-get $APTOPT -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install $PKGS"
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

# The USB build's own record of what it installed
in-target sh -c 'dpkg -l | grep -c "^ii"'
echo "allstarVCR install finished: $(date)"
}

db_progress INFO allstarvcr/progress-install
install_packages >>"$LOG" 2>&1
db_progress INFO allstarvcr/progress-finish
finish_setup >>"$LOG" 2>&1
exit 0
