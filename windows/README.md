# allstarVCR Node Builder for Windows

Makes a plug-and-play SD card for a Raspberry Pi AllStarLink node. Fill in one form on your Windows PC,
write the card, put it in the Pi and power it on. About 30-45 minutes later you have:

- a working **AllStarLink 3** node: your node number, node password, callsign and node type, registered
  with AllStarLink
- the **allstarVCR** dashboard at `http://node<number>.local:8080`
- Wi-Fi, a login for SSH and the Cockpit web console, and your time zone

**Or an old PC instead of a Pi:** choose **PC (USB drive)** under "What are you setting up?". The
Node Builder writes a USB drive (2 GB or more) that installs Debian 12, AllStarLink 3 and allstarVCR
on a 64-bit PC (2 GB memory, 8 GB disk or more; its whole disk is erased), with the same settings, so
the PC sets itself up like a Pi card. Tick **Install without asking** (and confirm, like Rufus) for a
PC with no screen or keyboard: the drive then installs 10 seconds after the PC starts from it, without
the usual "erase this disk?" question. When it has finished it erases your settings from the drive
and boots the PC's own disk from then on. Details: `tools/usb/README.md`.

**Back up a working node:** once the node is set up the way you like it, shut it down (`sudo poweroff`,
or Cockpit > Shut down), put its SD card (or a PC's USB drive) in this PC, pick it in the drive list
and click **Back up this card to a file**. The whole card is saved one-to-one, compressed
(`.img.gz`: empty space costs almost nothing), with a SHA-256 file next to it. **Restore a backup to
this card** writes it back exactly as it was (same node, same settings, nothing to set up again) to a
card at least as large. Raspberry Pi Imager or balenaEtcher can write the backup too.

## What you need

- A Windows 10 or 11 PC with an SD card reader
- A **Raspberry Pi 5, 4, 3 or Zero 2 W** (64-bit; a 4 or 5 is recommended, the Zero 2 W has only 512 MB), its power supply, and a microSD card of **8 GB or more**
  (everything on it will be erased)
- **Raspberry Pi Imager 2.0 or newer** installed from <https://www.raspberrypi.com/software/>.
  The Node Builder uses it to write and verify the card.
- Your **AllStarLink node number and node password**: log in at <https://allstarlink.org/>, then open
  Node Settings (<https://allstarlink.org/portal/nodes.php>; it only works once you're logged in), click
  your node and copy its password. The node password is not your portal login. The Node Builder has
  buttons for both pages next to the password box. (Private nodes 1000-1999 need no password.)
- Your Wi-Fi name and password, or an Ethernet cable for the Pi

## Steps

1. **Unzip** the whole folder (right-click the zip → *Extract All*). If Windows blocked the download,
   right-click the zip first → *Properties* → tick **Unblock** → OK.
2. Insert the SD card into the PC. (You can also insert it later: the card list updates by itself.)
3. Double-click **`Start-NodeBuilder.cmd`** and click **Yes** when Windows asks for administrator access.
   Writing a card needs it.
   A small **Starting the allstarVCR Node Builder** window shows while it loads: give it up to a minute
   (longest the first time). Click once and wait. Starting it again just brings the open one to the front.
4. Fill in the form:

   | Section | What to enter |
   |---|---|
   | Your station | Callsign, node number, node password, node type, optional description and location, time zone |
   | Raspberry Pi login | Hostname (default `node<number>`), username (`asl` recommended) and a password |
   | Wi-Fi | Network name, password and country, or turn Wi-Fi off for Ethernet |
   | Dashboard | Login and password for the allstarVCR web page |

5. Pick the SD card, tick the "will be erased" box, and click **Write card**. If the drive looks like a USB
   hard drive or SSD rather than an SD card, it is marked **HARD DRIVE / SSD?** and you are warned
   before anything is written. The program then:
   - downloads the official AllStarLink image (about 1 GB, once) and checks its SHA-256
   - writes the card with Raspberry Pi Imager, which verifies the write and ejects the card

   Writing takes 5-15 minutes.
   With **Secure https** ticked (the default), the program also makes an https certificate for
   `<hostname>.local` and, once the card is written, adds a certificate authority to this PC that is
   only allowed to vouch for that one name. Its private key is thrown away, so it can never sign
   anything else. The dashboard and Cockpit (port 9090) then open without a browser warning on this
   PC. For other devices, install the `.crt` file saved on your Desktop, or accept the warning.
   **T-Mobile Home Internet / cellular / CGNAT:** tick "register over IAX" under Your station, so other
   nodes can connect to yours (also in the dashboard later: Settings > AllStarLink registration).
   **44Net Connect (optional):** if your internet provider uses CGNAT, tick it and paste the WireGuard
   config and private key from [connect.44net.cloud](https://connect.44net.cloud/). The Pi sets up the
   tunnel at first boot (only AllStarLink connections are let in on its public 44.x address). It can
   also be set up later from the dashboard: Settings > 44Net Connect.
6. Put the card in the Pi, connect power (and Ethernet if not using Wi-Fi), and **wait 30-45 minutes**.
   The Pi restarts a few times while it sets up, installs updates, configures your node and installs
   the dashboard. Don't unplug it during this time.
7. Open the addresses shown at the end. They're also saved to a text file on your Desktop:
   - **Dashboard:** `http://node<number>.local:8080`
   - **Cockpit** (system admin): `https://node<number>.local:9090`. Accept the certificate warning.
   - **Allmon3:** `http://node<number>.local/allmon3/`

## After setup

- **Radio interface:** USB radio interfaces work with default audio levels. To fine-tune them, open
  Cockpit → Terminal and run `sudo asl-menu`.
- **Progress or problems:** `sudo cat /var/log/allstarvcr-firstboot.log` on the Pi (via Cockpit → Terminal
  or SSH) shows each first-boot step.
- **Retries:** if the Pi had no internet, first boot retries automatically every 5 minutes for about an
  hour. Fix the network and it continues.
- **Settings reuse:** the Node Builder remembers everything except passwords for the next card. It saves
  them in `%LOCALAPPDATA%\allstarVCR\`, along with the downloaded image.

## Security notes

- Passwords are only in the temporary first-boot script on the card. The Pi deletes it during first boot,
  along with the settings file the first-boot service uses.
- The Wi-Fi password is never written to the card. Only the hashed WPA key is, the same as Raspberry Pi
  Imager does.
- The AMI password, which links the dashboard to Asterisk, is generated randomly for each card.
- The dashboard only answers on your local network. For remote access, use a VPN or an SSH tunnel.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Raspberry Pi Imager ... not found" | Install Imager 2.0+ and restart, or use **Locate rpi-imager.exe** |
| The SD card isn't listed | Use a USB or built-in SD reader. The list updates every few seconds, or click **Rescan drives**. Internal drives are never shown, on purpose. |
| The browser still warns about the certificate | Use `https://<hostname>.local:<port>`, not the IP address (the certificate is only for the name). Firefox: Settings > Privacy & Security > Certificates > "Allow Firefox to trust third-party root certificates". Check the certificate: `powershell -ExecutionPolicy Bypass -File NodeBuilder.ps1 -TlsSelfTest` |
| A drive is marked HARD DRIVE / SSD? | Windows says it is a hard drive or SSD (or its name says so), not an SD card. Unplug USB backup drives while you write the card, so you can't pick one by mistake. |
| Imager fails with "not in list of removable volumes" | Copy the log text and report it. Your card reader may use a device name we don't expect yet. |
| Can't open `node<number>.local` | Some networks don't support `.local` names. Find the Pi's IP address in your router's device list. |
| Dashboard page doesn't load after 45 minutes | Check `/var/log/allstarvcr-firstboot.log`. The most common causes are a wrong Wi-Fi password or no internet. |
