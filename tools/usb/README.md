# allstarVCR PC installer (USB drive)

A USB drive image that turns an old 64-bit PC into an AllStarLink node with allstarVCR.

Before you start, in the PC's BIOS/UEFI setup (usually F2, Del or F10 right after switching on):

- **Storage / SATA mode: AHCI**, not RAID, Intel RST or Optane. In RAID/RST mode the installer
  can't see the PC's own disk (many Dell, HP and Lenovo PCs ship this way).
- **Secure Boot: off** if the PC won't start from the USB drive or stops right after the menu.
- **TPM** (Intel PTT, AMD fTPM, "Security Chip"): **off** if the PC still has trouble starting the
  installer. The node doesn't use it.

Then:

1. Write `allstarvcr-pc-installer-<version>.iso` to a USB drive (4 GB or larger) with
   [balenaEtcher](https://etcher.balena.io/) or Rufus (choose "DD image" if Rufus asks).
2. Boot the PC from the drive (usually F12, F11, F10, F8 or Esc for the boot menu) and choose
   **Install allstarVCR node**. It works with both UEFI and older BIOS computers.
3. Confirm the one question: which disk will be erased (model and size). **No** changes nothing
   and offers another disk or switching the computer off (if the PC's own disk isn't listed, set
   the storage mode to AHCI). **Yes** clears what the old system left on that disk
   (partitions, LVM, RAID and ZFS labels, so a disk from Proxmox or a NAS works too) and installs Debian 12, AllStarLink 3 (as on the ASL
   Raspberry Pi appliance: Cockpit, Allmon3, firewalld, `.local` names), text to speech and
   allstarVCR. Everything comes from the drive: no internet is needed to install. Allow 15-30
   minutes; the computer restarts when it's done (remove the USB drive then). The bar can sit at
   about 14% on "Installing AllStarLink and allstarVCR" for a long time: that's normal. Alt+F4
   shows the live log, Alt+F1 goes back.
4. On the computer's own screen, a setup asks for: a password for logging in to the computer (user
   `allstar`), call sign, node number and password, node type, time zone, the dashboard login, and
   a name for the computer on your network. The computer must be online for this part (Ethernet,
   or set up Wi-Fi from the setup screen). It then configures the node with AllStarLink's own
   `node-setup` and starts allstarVCR, exactly like a Raspberry Pi card made by the Node Builder.
5. Open `http://<name>.local:8080` (or the address the setup screen shows) from another computer.

Requirements: a 64-bit (x86-64) PC, 2 GB RAM or more, a disk of 8 GB or more. The installer
offers the first internal disk that isn't the USB drive (USB-attached disks are never picked on
their own, but can be chosen from the disk list).

Updates afterwards come from the internet as on any node: Debian, AllStarLink
(repo.allstarlink.org) and allstarVCR (apt.allstarvcr.com, nightly if left on).

## Set up a node with no screen or keyboard (Windows Node Builder)

The Windows **Node Builder** writes this drive too: choose **PC (USB drive)** under "What are you
setting up?", fill in the same form as for a Raspberry Pi (call sign, node, logins, Wi-Fi, https,
44Net Connect) and click **Write USB drive**. Your settings go onto the drive, so the PC sets up the
node by itself at first boot (the same first-boot script as a Pi card) and the setup screen is skipped.

**Install without asking** (with a second box to confirm, like Rufus) is for a PC with no screen or
keyboard: the drive starts installing 10 seconds after the PC starts from it and erases its disk
without the usual question. Never plug such a drive into another computer.

When the install has finished, the installer erases the settings (passwords) from the drive and
points the drive's boot menu at **Boot from this computer's disk** with a 10-second countdown, so a
drive left in a headless PC that starts from USB first just hands over to the installed system.

On Linux or macOS, `tools/usb/configure-image.py IN.iso OUT.iso --settings FILE [--autostart]` does
the same to a copy of the image (FILE: the Node Builder's `KEY='value'` lines; see the script).

How it works: the image has a 64 KiB settings slot (`/allstarvcr/node-settings.txt`, empty marker
unique to each build) and two countdown spots in the boot menus, each occurring exactly once. The
tools overwrite them in a copy with text of the same length, so nothing else in the image moves,
and record their byte offsets in the settings for the installer's clean-up.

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
- adds **Install allstarVCR node** as the first boot-menu entry for BIOS and UEFI, and **Boot from
  this computer's disk** as the second. Nothing starts by itself (unless the Node Builder made an
  "install without asking" drive): Debian's 30-second speech-synthesis timeout is removed.
- writes `pc-installer.json` (name, version, url, sha256, size) for the Node Builder's download.

The allstarVCR version on the drive is the newest release on apt.allstarvcr.com at build time.

Files on the installed system: install log `/var/log/allstarvcr-install.log`, setup log
`/var/log/allstarvcr-firstboot.log`, build details `/etc/allstarvcr/usb-build-info.txt`. Run the
setup again with `sudo allstarvcr-pc-setup` (it runs at every boot until it has finished once).
