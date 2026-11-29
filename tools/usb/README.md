# allstarVCR PC installer (USB drive)

A USB drive image that turns an old 64-bit PC into an AllStarLink node with allstarVCR:

1. Write `allstarvcr-pc-installer-<version>.iso` to a USB drive (4 GB or larger) with
   [balenaEtcher](https://etcher.balena.io/) or Rufus (choose "DD image" if Rufus asks).
2. Boot the PC from the drive (usually F12, F11, F10, F8 or Esc for the boot menu) and choose
   **Install allstarVCR node**. It works with both UEFI and older BIOS computers.
3. Confirm the one question: which disk will be erased (model and size). **No** turns the
   computer off and nothing is changed. **Yes** installs Debian 12, AllStarLink 3 (as on the ASL
   Raspberry Pi appliance: Cockpit, Allmon3, firewalld, `.local` names), text to speech and
   allstarVCR. Everything comes from the drive: no internet is needed to install. Allow 15-30
   minutes; the computer restarts when it's done (remove the USB drive then).
4. On the computer's own screen, a setup asks for: a password for logging in to the computer (user
   `allstar`), call sign, node number and password, node type, time zone, the dashboard login, and
   a name for the computer on your network. The computer must be online for this part (Ethernet,
   or set up Wi-Fi from the setup screen). It then configures the node with AllStarLink's own
   `node-setup` and starts allstarVCR, exactly like a Raspberry Pi card made by the Node Builder.
5. Open `http://<name>.local:8080` (or the address the setup screen shows) from another computer.

Requirements: a 64-bit (x86-64) PC, 2 GB RAM or more, a disk of 8 GB or more. The installer uses
the first internal disk that isn't the USB drive (USB-attached disks are never chosen).

Updates afterwards come from the internet as on any node: Debian, AllStarLink
(repo.allstarlink.org) and allstarVCR (apt.allstarvcr.com, nightly if left on).

## Building the image

```
tools/usb/build-usb.sh [WORKDIR]
```

Runs without root on any Debian/Ubuntu machine with curl, gpg, apt-get, apt-ftparchive, dpkg-deb,
7z, openssl, git and xorriso (`XORRISO=/path/to/xorriso` if it isn't on PATH). It:

- downloads the official Debian 12 netinst image and checks it against the Debian CD signing key;
- collects every package for AllStarLink 3, the ASL appliance package, `asl3-tts` and allstarVCR
  (with dependencies) using apt in a private folder, verified against each repository's own key;
- adds them to the image with `preseed.cfg` (automatic install), `pick-disk.sh` (chooses and
  confirms the disk), `late.sh` (installs the packages, sets up apt sources, NetworkManager and the
  first-boot setup) and a snapshot of this repository (the setup scripts: `deploy/pc-setup.sh`,
  `deploy/pi-firstboot.sh`, `deploy/pi-node-config.sh`);
- adds **Install allstarVCR node** as the first boot-menu entry for BIOS and UEFI. Nothing starts by
  itself: Debian's 30-second speech-synthesis timeout is removed on this drive.

The allstarVCR version on the drive is the newest release on apt.allstarvcr.com at build time.

Files on the installed system: install log `/var/log/allstarvcr-install.log`, setup log
`/var/log/allstarvcr-firstboot.log`, build details `/etc/allstarvcr/usb-build-info.txt`. Run the
setup again with `sudo allstarvcr-pc-setup` (it runs at every boot until it has finished once).
