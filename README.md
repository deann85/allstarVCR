# allstarVCR: AllStarLink Node Dashboard, Scheduler, Net Guide & Recorder

A modern web dashboard for an **AllStarLink 3** node (Asterisk + app_rpt). Install it on your own node,
answer a few questions (callsign, node number, AMI password), and you get:

- **Dashboard**: live RX/TX state, Asterisk uptime, connected nodes (callsign, description, mode, direction,
  connected time, last key-up), Quick Connect, a favorites speed-dial grid with live online/keyed status.
- **Scheduler**: recurring or one-time connect/disconnect jobs in your timezone, with an execution history.
- **Net Guide**: a TV-guide timeline of nets. Click a net to **Connect Now** or **Auto-Tune** (schedule it).
  Optionally syncs the AllStarLink net directory from QSO1.
- **Net recorder**: record a net to MP3 (listen-only, never keys your transmitter) with a talker timeline.
- **Calendar and public widget**: your week at a glance, plus an optional read-only schedule widget for
  your QRZ page.

It runs on **x86_64 PCs/VMs** and **Raspberry Pi 4/5** with a 64-bit OS (a Pi 3 or Pi Zero 2 W works too, for a single node). No code edits needed: every
station-specific value comes from one settings file, `.env`.

> **New Raspberry Pi node? Use the Windows Node Builder.** Fill in one form on your PC (callsign, node
> number and password, Wi-Fi) and it writes a plug-and-play SD card. The Pi configures the AllStarLink
> node and installs allstarVCR by itself on first boot. See [windows/README.md](windows/README.md); build the
> zip with `./windows/build-package.sh`.

---

## Contents

1. [Requirements](#requirements)
2. [Step 1: Give the dashboard AMI access](#step-1-give-the-dashboard-ami-access)
3. [Step 2: Download and configure](#step-2-download-and-configure)
4. [Step 3, option A: Bare-metal install (systemd)](#step-3-option-a-bare-metal-install-systemd)
5. [Step 3, option B: Docker Compose](#step-3-option-b-docker-compose)
6. [First-run web setup wizard](#first-run-web-setup-wizard)
7. [Settings reference](#settings-reference)
8. [Updating, changing settings, uninstalling](#updating-changing-settings-uninstalling)
9. [Troubleshooting](#troubleshooting)
10. [Feature details](#feature-details)
11. [Development](#development)

---

## Requirements

| | Supported |
|---|---|
| **Hardware** | Raspberry Pi 4 or 5 (2 GB+ RAM) recommended, or any x86_64 PC / VM. A Pi 3 or **Pi Zero 2 W** (512 MB) runs one node with light use: recording and live listening work, but it leans on swap, and video streaming (YouTube etc.) is too heavy for it. |
| **OS** | 64-bit **Debian 12 (Bookworm)** or **Debian 13 (Trixie)**, including the **ASL3 appliance image** for Raspberry Pi |
| **AllStarLink** | **ASL3** installed and working, with your node defined in `/etc/asterisk/rpt.conf` |
| **Network** | Internet access during install (downloads Node.js and packages) |
| **Docker** (option B only) | Docker Engine with the Compose plugin |

Check your system: `uname -m` should print `x86_64` or `aarch64`. 32-bit Raspberry Pi OS (`armv7l`) is not
supported; reinstall with the 64-bit image.

You'll need:

- your **callsign** and **AllStar node number**
- **sudo** access on the node
- an **AMI password** (Step 1)

---

## Step 1: Give the dashboard AMI access

The dashboard talks to Asterisk only through the **Asterisk Manager Interface (AMI)**. It never edits your
Asterisk configuration, so this one-time step is yours to do.

1. **Back up** the file first:

   ```bash
   sudo cp /etc/asterisk/manager.conf /etc/asterisk/manager.conf.bak
   ```

2. Open it:

   ```bash
   sudo nano /etc/asterisk/manager.conf
   ```

3. In the `[general]` section make sure AMI is on and only listens locally:

   ```ini
   [general]
   enabled = yes
   port = 5038
   bindaddr = 127.0.0.1
   ```

4. Use the existing `[admin]` user (ASL3 creates it; its `secret =` line is the password), **or** add a user
   for the dashboard at the end of the file. Pick your own password: no spaces, quotes, brackets or `;`.
   Write it exactly like this, with **no quotes** around the password:

   ```ini
   [admin]
   secret = YourAmiPassword
   deny = 0.0.0.0/0.0.0.0
   permit = 127.0.0.1/255.255.255.255
   read = all
   write = all
   ```

   (`./setup.sh` prints this section filled in with your own username and password.)

5. Save (`Ctrl+O`, `Enter`, `Ctrl+X`) and load the change **without** restarting Asterisk:

   ```bash
   sudo asterisk -rx "manager reload"
   sudo asterisk -rx "manager show users"     # your user should be listed
   ```

   If you prefer a full restart, back up first (step 1), then `sudo systemctl restart asterisk`. A restart
   briefly drops your node off the air, so avoid net times.

---

## Step 2: Download and configure

```bash
sudo apt-get update && sudo apt-get install -y git curl
git clone https://github.com/deann85/allstarVCR.git
cd allstarVCR
./setup.sh
```

> **Most people don't need these steps.** On an AllStarLink 3 node, the signed package installs with one
> command and updates itself: `curl -fsSL https://apt.allstarvcr.com/setup.sh | sudo bash`, then finish
> in the browser (see [allstarvcr.com/install](https://allstarvcr.com/install/)). For a new Raspberry Pi
> node, use the Node Builder for Windows from the same page. The steps here install from source.

`./setup.sh` (no sudo needed):

- checks your system (CPU type, OS, Asterisk, Node.js, Docker, `lame`) and only installs a missing package
  if you answer **y**;
- asks for your callsign, node number, description, location, timezone, AMI login, and a dashboard
  login and password;
- checks every answer (for example, that the node number exists in `rpt.conf`);
- writes `.env` in the project folder, readable only by you, backing up any previous one;
- prints the `manager.conf` section from Step 1 with your values.

Prefer a text editor? `cp .env.example .env && nano .env` works too (see [Settings reference](#settings-reference)).

---

## Step 3, option A: Bare-metal install (systemd)

Recommended for the ASL3 Raspberry Pi appliance and most nodes.

```bash
sudo ./install.sh
```

The installer:

- downloads the official **Node.js 22 LTS** build for your CPU (x64 or arm64, SHA-256 verified) into
  `/opt/allstarvcr/node`. Debian's own Node.js is too old; nothing is added to apt.
- builds the web interface and installs the app to `/opt/allstarvcr` (`app/`, `data/`, `.env`), keeping
  `data/` and `.env` on upgrades.
- installs the **`allstarvcr` systemd service** from [`deploy/allstarvcr.service.example`](deploy/allstarvcr.service.example):
  - runs as the non-root `asterisk` user
  - starts at boot and restarts automatically
  - may only write to its data folder, settings file and recorder spool
  - logs to the journal only, with a rate limit, to spare SD cards
- **asks before** installing `lame` (for recordings), opening a ufw port for the public widget, or setting up
  nightly automatic updates. `sudo YES=1 ./install.sh` answers yes to all.

Then open `http://<node-ip>:8080` and log in with the dashboard login from `setup.sh`.

```bash
journalctl -u allstarvcr -f              # live logs
sudo systemctl restart allstarvcr        # restart
```

**Raspberry Pi tips:** use a good SD card or, better, boot from USB/SSD. To keep logs in RAM, set
`Storage=volatile` in `/etc/systemd/journald.conf` (logs then reset on reboot).

**Installing by hand instead:** copy `deploy/allstarvcr.service.example` to
`/etc/systemd/system/allstarvcr.service` and replace `@PREFIX@`, `@RUN_USER@` and `@REC_SPOOL@`, as
explained at the top of the file.

---

## Step 3, option B: Docker Compose

Works the same on amd64 and arm64 (Raspberry Pi 4/5). The image builds natively for your CPU.

```bash
./setup.sh                                   # creates .env (must exist before starting)
sudo install -d -o asterisk -g asterisk /var/spool/asterisk/monitor/asl-dashboard   # recorder spool
docker compose up -d --build
docker compose logs -f
```

Open `http://<node-ip>:8080`. The compose file uses `network_mode: host` so the container can reach AMI on
`127.0.0.1:5038`. It mounts:

| Host path | Purpose |
|---|---|
| `./.env` | your settings |
| `./data` | `db.json` (favorites, schedules, nets, history) and recordings |
| `/var/lib/asterisk` (read-only) | `astdb.txt` node database for callsigns/descriptions |
| `/var/spool/asterisk/monitor/asl-dashboard` | where Asterisk writes recordings in progress |

Logs are capped at 3 × 5 MB. To build one image for both CPU types and push it to a registry:
`docker buildx build --platform linux/amd64,linux/arm64 -t <you>/allstarvcr --push .`

---

## First-run web setup wizard

If the dashboard starts with **no settings, or placeholders** (callsign `N0CALL`, no AMI password, or the
example dashboard password), it shows an **Initial Node Setup** page instead of the dashboard. Browse to
`http://<node-ip>:8080`.

- Fill in the form. **Test AMI login** checks your AMI user before you save.
- **Save** writes `.env` in the app folder and restarts into the dashboard.
- After that, the setup page is gone. To change settings later, use `./setup.sh` or edit `.env`.
- Like the dashboard, the wizard only answers on your local network. Finish it promptly after installing.

---

## Settings reference

Everything lives in `.env` (installed copy: `/opt/allstarvcr/.env`). [`.env.example`](.env.example) explains
each line.

| Setting | Example | Meaning |
|---|---|---|
| `CALLSIGN` | `N0CALL` | Your callsign (header, page title, public widget) |
| `NODE_NUMBER` | `12345` | Your AllStar node; must match a `[12345]` stanza in `rpt.conf` |
| `NODE_DESCRIPTION` | `2m Simplex Node - City, ST` | Optional, shown under the node number |
| `NODE_LOCATION` | `City, ST` | Optional, shown in the footer |
| `TIMEZONE` | `America/New_York` | Schedules and every time shown use this zone (`timedatectl list-timezones`) |
| `AMI_HOST` / `AMI_PORT` | `127.0.0.1` / `5038` | Where AMI listens |
| `AMI_USERNAME` / `AMI_PASSWORD` | `admin` / … | The `manager.conf` user from Step 1 |
| `DASHBOARD_ADMIN_USER` / `DASHBOARD_ADMIN_PASSWORD` | `admin` / … | Login for the whole dashboard. Leave both empty only on a trusted LAN |
| `APP_PORT` / `APP_HOST` | `8080` / `0.0.0.0` | Dashboard web port and address |
| `PUBLIC_WIDGET_PORT` | `8090` | Optional read-only widget listener (off when empty) |
| `ALLOW_PUBLIC_DASHBOARD`, `DASHBOARD_ALLOW_IPS`, `DASHBOARD_ALLOWED_ORIGINS` | | Remote access rules (see [Security](#security)) |
| `COMMAND_MODE`, `DTMF_*` | `cmd`, `*3` | How link commands are sent (see [Node commands](#node-commands)) |
| `RECORD_*` | | Recorder spool folder and limits |
| `AMI_MOCK` | `false` | `true` simulates a node (UI development without Asterisk) |

Older names from earlier versions still work: `LOCAL_NODE`, `AMI_SECRET`, `WEB_USER`, `WEB_PASSWORD`, `PORT`,
`HOST`, `SCHEDULE_TZ`. `setup.sh` renames them when you re-run it.

> **Set a dashboard password.** Anyone who can open the page can key your transmitter, and you remain the
> control operator for anything the scheduler does.

**Staying logged in.** After you log in once, the dashboard remembers that browser for a year with a
signed cookie, so it doesn't ask again when the browser is reopened. On a shared computer, use
**Settings → Station → Forget this browser**. Changing `DASHBOARD_ADMIN_USER` or `DASHBOARD_ADMIN_PASSWORD`
(then restarting) logs out every remembered browser; so does deleting `data/remember-secret`.

---

## Updating, changing settings, uninstalling

| Task | Bare metal | Docker |
|---|---|---|
| Update | `git pull && sudo ./install.sh` | `git pull && docker compose up -d --build` |
| Change settings | `./setup.sh && sudo ./install.sh` | `./setup.sh && docker compose restart` |
| Uninstall | `sudo ./install.sh uninstall` (asks before deleting your data) | `docker compose down` |

Your schedules, nets, favorites and recordings are kept across updates.

---

## Troubleshooting

**Check the whole install at once:** `sudo bash /opt/allstarvcr/bin/allstarvcr-check.sh` (read-only). It checks the
files, services, the dashboard answering with its login and live connection, Asterisk and the node, AllStarLink
registration, 44Net / WireGuard, the firewall, https, updates, disk, clock and Raspberry Pi power, and says what to
do about anything wrong.

**"AMI offline" / "Connection refused" on 127.0.0.1:5038**
AMI isn't enabled or not on that port. Check `[general]` in `/etc/asterisk/manager.conf` (Step 1), run
`sudo asterisk -rx "manager reload"`, and confirm with `sudo ss -ltnp | grep 5038`.

**"Authentication failed" / AMI refused the login**
The username or password in `.env` doesn't match `manager.conf`. Compare them
(`sudo asterisk -rx "manager show user admin"`), fix `.env` with `./setup.sh`, then restart the dashboard.
Make sure the `permit =` line allows `127.0.0.1`.

**"XStat: … is node NNNNN defined in rpt.conf?"**
`NODE_NUMBER` doesn't match your node. List your nodes with `sudo grep -E '^\[[0-9]+\]' /etc/asterisk/rpt.conf`.

**Can't open the page from another computer**
- *Firewall:* on the ASL3 Raspberry Pi image (firewalld), `install.sh` opens the dashboard port once by
  itself (it notes the port in `/etc/allstarvcr/firewall-port`; delete that file to have it opened again
  at the next update). Otherwise allow the port from your LAN only, e.g.
  `sudo ufw allow from 192.168.0.0/16 to any port 8080 proto tcp`, or open it in the Cockpit web console
  (`https://<node-ip>:9090` → Networking → Firewall).
- *Port clash:* Cockpit uses **9090** and Allmon3 uses Apache on **80**. Don't set `APP_PORT` or
  `PUBLIC_WIDGET_PORT` to those.
- *403 "only answers on the local network":* you reached the node through a public address. See
  [Security](#security).

**The page looks broken or old after an update**
Hard-refresh (`Ctrl+Shift+R`, or `Cmd+Shift+R` on Mac), or click **Reload** on the yellow "dashboard was
updated" banner. If that doesn't help, clear the browser cache for the node's address.

**The setup page keeps coming back**
`.env` still has a placeholder (`N0CALL`, `your-ami-secret` or `change-me`), or the service can't read it.
The log line `[setup] not configured yet: …` says which. Run `./setup.sh`, then `sudo ./install.sh`.

**Docker: "is a directory" error for .env**
Docker created a folder because `.env` didn't exist yet. Run `rmdir .env && ./setup.sh`, then
`docker compose up -d`.

**Times are an hour off / wrong zone**
Set `TIMEZONE` to your IANA zone (e.g. `America/Denver`), not an abbreviation like `MST`.

**Recordings fail**
Install `lame` (`sudo apt-get install -y lame`) and make sure the spool folder exists and belongs to
`asterisk` (see the Docker steps).

**Where are the logs?**
Bare metal: `journalctl -u allstarvcr -n 100`. Docker: `docker compose logs --tail 100`.

---

## Feature details

### Node commands

| Button | `COMMAND_MODE=cmd` (default) | `COMMAND_MODE=fun` |
|---|---|---|
| Connect (transceive) | `rpt cmd N ilink 3 T` | `rpt fun N *3T#` |
| Monitor | `rpt cmd N ilink 2 T` | `rpt fun N *2T#` |
| Disconnect | `rpt cmd N ilink 1 T` | `rpt fun N *1T#` |
| Disconnect all | `rpt cmd N ilink 6 N` | `rpt fun N *76` |

`cmd` mode calls app_rpt's ilink functions directly, so it works regardless of how your `[functions]` stanza is
mapped. Use `fun` if you want link commands to go through your own DTMF table; the DTMF prefixes and the `#`
suffix are configurable in `.env`. Every node number is validated (digits only) before it reaches AMI, and
AMI fields containing CR/LF are refused.

### Scheduler

Schedules run as `node-cron` jobs in your `TIMEZONE`.

- Each connect/disconnect is sent over AMI, retried up to 3 times if AMI is down, and logged in
  **Execution History**.
- A scheduled connect is checked: if the link isn't up 30 seconds later (the far node was busy or
  didn't answer), it's sent again, within the same 3 tries. Both times are on the Settings page.
- One-time schedules switch themselves off when done.
- A connect is skipped if you're already linked to that node in the same mode, and a disconnect is skipped
  if you aren't linked. That way app_rpt doesn't announce "already connected" on the air.
- **One minute before each scheduled connect**, nodes linked by *earlier schedules* are disconnected, so
  back-to-back nets don't overlap. Nodes you linked by hand are left alone. Each drop appears in the
  history as `pre-drop`.
- Jobs run only while the dashboard is running; the service restarts it automatically.

#### Nets linked by cron jobs

Many nodes link nets with cron jobs (`asterisk -rx "rpt fun 123456 *32000"`). Cron and the scheduler
shouldn't both drive the links: cron's links count as hand-made, so the pre-drop leaves them up (two nets at
once), and a cron "disconnect all" cuts off scheduled nets. So:

- **A new install** on a node with such cron jobs moves them into the scheduler (`bin/cron-import.sh`).
  `install.sh` lists what it found and asks first (a packaged install proceeds). Upgrades never touch the
  crontab. `CRON_IMPORT=no` skips it.
- **On an existing install:** Scheduler → **Import cron jobs** does the same.
- Each connect (`*3`/`*2` or `rpt cmd … ilink 3|2`, with the node's own `rpt.conf` function codes) is paired
  with the disconnect that follows it (`*1<node>` or disconnect-all) and becomes a weekly schedule marked
  **from cron**. Those cron lines are commented out with a `#allstarVCR-imported <date>#` marker, after a
  backup in `/opt/allstarvcr/backups/`. Lines that do anything else (scripts, date-specific lines, other
  commands, a nightly disconnect-all that also runs on other days) keep running and are listed with the reason.
- **Undo** on the Scheduler page switches exactly those lines back on and removes the schedules made from them.

### QSO1 net directory sync

The Net Guide can import the AllStarLink net directory from [QSO One](https://qso1.net/nets/allstarlink),
used with the site owner's permission. Open **Net Guide → QSO1 Directory**, turn on the daily sync, or click
**Sync now**.

At QSO One's request, nodes don't load qso1.net themselves: allstarVCR's server fetches the list once an hour
(identifying as allstarVCR, `tools/qso1-cache.js`) and publishes a copy at
`https://allstarvcr.com/data/qso1-allstarlink.json`, which nodes sync from (`QSO1_URL` changes it, for testing).
QSO One is credited wherever its nets are shown.

- Every net's time is converted from its own timezone to yours, including day changes.
- Monthly nets ("1st Saturday") are stored as their next ~3 months of dates and refreshed on each sync.
- The same session listed in several timezones is merged into one entry.
- Blank hub names are filled in from `astdb.txt`. Categories are guessed from the net name (ARES → emergency,
  SKYWARN → weather, and so on).
- Not imported:
  - nets QSO1 marks as possibly inactive
  - one-time events (no date in the source)
  - unrecognized schedule rules

  The QSO1 panel shows how many were skipped.
- **Your changes win.** Editing an imported net keeps your version and stops it syncing. Deleting one keeps
  it deleted (use *Restore deleted* to undo). Nets you add yourself are never touched.
- **Auto-Tune follows the net.** Weekly Auto-Tune schedules made from a net are re-timed when the net's time
  changes after a sync or after you edit it. Each change is logged.
- The sync runs daily at 3:30 AM, and also at startup if the last sync is more than 20 hours old.

### Net recorder

The recorder only runs when you start it: the **● Record** button (Dashboard or Recordings page), or a
schedule or Auto-Tune with **Record** ticked, which records from its connect time to its disconnect time.

1. Over AMI, the dashboard loads `app_record` and adds a three-line dialplan context, `[asl-dashboard-record]`,
   to the **running** Asterisk. The context runs `Rpt(<node>,P)` (phone mode). No config files are changed,
   and an Asterisk restart removes both.
2. It places an internal call into that context. The call hears everything the node hears and transmits,
   and never sends DTMF, so it can't key the transmitter. The other side of the call records to
   `RECORD_SPOOL_DIR`.
3. On stop (or the safety limit), the audio is converted to MP3 with `lame` (8 kHz mono, about 11 MB per hour)
   and stored in `data/recordings/`.
4. Recordings made for a specific node **stop by themselves if that node drops off your links** for more than
   `RECORD_DROP_GRACE_SEC` (15 s).
5. Playback shows a colored talker timeline (which directly linked node was keyed, and when) with
   *Previous/Next transmission* and 1–2× speed. Dead air is already cut out when the recording ends (see *Remove silence*, by default also pauses over 6 seconds between transmissions).
6. Every recording in the list has a play button and a **waveform** of its loudness: tap or click anywhere on it
   to play from there (arrow keys: ±10 s), so the talking in a long recording is easy to find. A recording with
   under 5% sound is marked *Mostly silent*. Each waveform is measured once in the background (`lame --decode`,
   100 ms windows, the same −48 dBFS threshold as the silence trimming) and cached in `data/waveforms/`. It's
   only served in the recordings list, behind the dashboard login like the audio itself. One recording plays at
   a time, and starting one stops live *Listen*.

Playback is in the browser only. Nothing is replayed over the air: Part 97 restricts retransmitting other
stations.

### Announcements

**Settings → Announcements** keeps a library of audio your node plays on the air: station IDs, net
reminders, club bulletins. There are three ways to add one:

- **Type it.** Your node speaks the text with [Piper](https://github.com/rhasspy/piper), which runs
  on the node itself with no online service. It comes from AllStarLink's own `asl3-tts` package,
  which the page installs on request (about 110 MB). Ready-made scripts cover a station ID, a hub
  welcome, "net starts in 15 minutes", a weekly net reminder, "please pause between transmissions",
  a weather net, a club meeting, a drill and an end-of-net thank-you. Fill in your call sign, node
  and net, and pick a voice. Call signs are read letter by letter and node numbers digit by digit.
  Besides the bundled voice, 160 free Piper voices in 44 languages (37 in English, male and
  female, US and British) can be downloaded from the page, 60-140 MB each, each checked against
  the SHA-256 of a pinned revision of the Piper voice collection. Multi-speaker voices let you
  pick a speaker (one has 109 British speakers, another over 2,000 American ones), and
  **Try this voice** plays a short sample before anything is saved. The collection is pinned to
  October 2026: voices retrained after that use speech sounds that the Piper in `asl3-tts` can't
  produce.
- **Record it** with your computer's or phone's microphone (the dashboard must be opened over https).
- **Import a file**: WAV, MP3, OGG, M4A, FLAC, or Asterisk `.ulaw` / `.gsm`, up to 10 minutes.

Everything is stored the same way, as an 8 kHz 16-bit mono WAV in `DATA_DIR/announcements/`, which
Asterisk plays natively. sox converts it: 300-3000 Hz band-limiting, a gentle compressor, peaks
normalized to -3 dBFS so every announcement is equally loud without over-deviating, dead air
trimmed, and a short lead-in so the first word isn't lost while the transmitter keys up.

**Test Play** plays an announcement now, on *this node only* (`rpt localplay`) or on *the node and
its links* (`rpt playback`: every connected node hears it too; ask a hub's owner before doing that
on a big hub).

**Scheduling:** on the Scheduler page, **+ Announcement** plays one at a set time, weekly or once,
and can repeat (for example a station ID every 10 minutes from 19:00 until 21:00). A scheduled
announcement never cuts into a conversation. It waits until the channel has been quiet for 5
seconds (nothing received, not transmitting, no linked node talking) and skips that play if the
channel stays busy for 3 minutes. Skipped plays show in the history. Both times are on the Settings
page.

On a Pi Zero 2 W, speaking a long text takes up to about a minute. That only happens once, when the
announcement is created.

### Recording several nets at once (recording nodes)

One node can only follow one net cleanly. To record nets that overlap, add **recording nodes**: extra
AllStar nodes in the same Asterisk, with no radio, that only ever link in monitor mode.

1. Get another node number for the same server in the [AllStarLink portal](https://www.allstarlink.org/portal/)
   (Node Settings → request a new node). Private numbers (1000–1999) need no password, but public nets
   usually refuse links from them.
2. **Settings → Nodes → Add a recording node** and enter the number. AllStarLink gives every node on one server
   the same node password, so a number close to one of your registered nodes (within 20, e.g. 409182 next
   to 409181) reuses that node's password, copied on the node itself. A number far from them is probably on
   another server, so the form asks for its password (you can switch either way). allstarVCR sets the node up
   with AllStarLink's own `node-setup` code (the same steps as `sudo asl-menu` → Add node, choosing
   "HUB node w/no radio interface"). It backs up `/etc/asterisk` to `/opt/allstarvcr/backups/` first and
   restores it if anything looks wrong.
3. Asterisk restarts once to load the node. allstarVCR waits until nothing is recording, nobody is listening,
   no node is linked and no schedule starts within 15 minutes, or you press **Restart now**.

Then:

- Schedules have a **Which of your nodes connects** choice: the main node, a specific recording node, or
  **Any free recording node** (picks one that is free when the net starts). Recording nodes need a disconnect
  time.
- Net Guide **Record** buttons use a free recording node, so the main node stays free for you.
  **Play** uses the node that already has the net, else a free recording node, else the main node.
- Drop-before-connect only drops links on the schedule's own node.
- The dashboard shows a card per recording node (links, recording, Listen).

This needs the root helper `allstarvcr-node.path` → `bin/node-manage.sh`, which `install.sh` sets up on ASL3 systems.
Without it, add a hub node with `sudo asl-menu` and list it in `.env` as `EXTRA_NODES=612345`.

### Network map

**Map** in the menu shows this node and everything linked to it. **Map** places nodes on the world by their
AllStarLink location, with links drawn as arcs: green for transceive, blue for monitor, and red with moving
dashes while a link is transmitting. **Web** shows the same network as rings around this node, which also
works for nodes that have no location (private nodes, EchoLink). Click a node for its details and a
Connect, Monitor or Disconnect button. Scroll, drag and pinch to zoom; **Fit** shows everything again.
Colours and corners come from the theme, so every theme restyles it.

- Where nodes are, and which nodes a hub links to, come from the public AllStarLink API, up to 200 nodes in one
  request, and are kept in `data/nodepos.json`. A node is looked up once and its place is kept (re-checked every
  two weeks, quietly); only the links of your direct neighbours are refreshed, every few minutes. Nodes the
  dashboard already looked up for your favorites cost no extra request. If you have opened the map in the last
  30 days, new nodes in the network are also placed in the background, at most one request a minute. Nodes the
  service doesn't know are retried after 10 minutes, then an hour, then a day. Requests keep to AllStarLink's
  published limits: at least 3 seconds apart, and when it says "too many requests" the app waits as long as asked.
  With `STATS_ENABLED=false` nothing is looked up.
- If AllStarLink has no location for your node, the map asks for a grid square (`EM85`, `EM85ab`) or
  `lat, lon`. It is saved on this node only.
- `MOCK_NETWORK=1` (with `AMI_MOCK`) adds a few nodes behind some links so there is a network to draw.

### Restart Asterisk and reboot the node

**Settings → General → Station → Power** has **Restart Asterisk** (links drop for about 20 seconds; the
dashboard stays up) and **Reboot node**. The same buttons appear in the **Updates** box when an update
needs a reboot or an Asterisk restart. Both run through the node helper. If anything would be cut off
(a recording, listeners, links, a net starting within 15 minutes), the confirm box says what, and you can
go ahead anyway. After a reboot the page waits for the node and reloads by itself.

### Backup and restore

**Settings → Backup** keeps a copy of everything needed to bring the node back after a dead SD card or a bad edit:
the node's Asterisk settings (`/etc/asterisk`: node number and password, radio tuning), 44Net Connect, the
dashboard's `.env` and its data (settings, favorites, schedules, nets, announcements). Recordings, downloaded
voices and caches are not included. Recordings stay where they're saved.

- **Back up now** to a USB drive (`allstarVCR/Backups/` on the drive) or **Download a backup** to your computer.
- **Automatic backups** (weekly by default; daily or off) go to the USB drive used for recordings, or the one you
  pick. They run between 2 and 5 am when nothing is going on, and keep the last 8 (adjustable). Backups made by
  hand are never removed.
- **Restore** a backup from the list, or **Restore from a file…** to upload one. The node helper checks every
  path in the file and saves the node as it is now as a "before restore" backup. It then puts the settings back
  and restarts Asterisk and the dashboard (about a minute). Recordings are kept.
- **On a new SD card:** install allstarVCR (Node Builder or `curl -fsSL https://apt.allstarvcr.com/setup.sh | sudo bash`).
  Plug in the USB drive and open the dashboard. The first-run setup page has **Bringing a node back?**: connect the
  drive (or pick the file) and press **Restore**. You don't need to fill in the form or run `asl-menu`.

Backups contain the node's passwords. Keep the drive or file somewhere safe.

### Talk from a computer or phone

**🎙 Talk** in the top bar transmits on the node from the browser's microphone. Arm it once (the
browser asks for the microphone), then push to talk: hold the **space bar** on a computer, or hold the
big **TX** button on screen (phones: "Tap on / tap off" is an option). Releasing, switching tabs or
losing the connection unkeys at once. One person talks at a time; a time-out timer (Settings → Talk,
3 minutes by default) cuts long transmissions. Listen is muted in that browser while it transmits.

- It needs a dashboard login (`DASHBOARD_ADMIN_USER` / `DASHBOARD_ADMIN_PASSWORD`), because it keys your transmitter.
- Browsers only allow the microphone over **https**. Turn on **Settings → Secure address (https) → Use https**:
  the dashboard then uses the node's own certificate (made once with openssl in `DATA_DIR/tls`), each device
  warns once ("not private": Advanced → Proceed), and `http://` addresses are sent to `https://`. Programs on
  the node itself (localhost) keep plain http. Nodes with a Node Builder certificate already use https.
- How it keys: the Listen call's phone-mode link gets DTMF `*99` to key and `#` to unkey (AMI `PlayDTMF`),
  which uses `99 = cop,6` (phone-mode PTT) in ASL3's default `rpt.conf` phone functions. If your
  `rpt.conf` has no such line, Talk says the node didn't key.
- Expect about half a second to a second of delay. You are the control operator: identify as usual.

### Live streaming (Broadcastify, YouTube, Facebook, Twitch, Icecast, any RTMP server)

**Settings → Streaming** sends a node's audio live to the internet. Add a stream, pick where it goes,
paste the server details, and turn it on. Several streams can run at once, for example a 24/7
Broadcastify feed plus YouTube during a net.

| Where to | What you paste | Where to find it |
|---|---|---|
| **Broadcastify** | Server, Port, Mount, Password | Your approved feed on broadcastify.com: My Feeds > the feed > Technicals. 16 kbps mono, 22.05 kHz is preset. |
| **Icecast** (any Icecast 2 server) | Server, Port, Mount, Password (user `source`) | Your server's source settings. Bitrate, sample rate, TLS and directory listing under "More settings". |
| **YouTube Live** | Stream key | YouTube Studio > Create > Go live > Stream. New channels need live streaming verified (can take 24 hours). |
| **Facebook Live** | Stream key | Live Producer > Streaming software. |
| **Twitch** | Stream key | Creator Dashboard > Settings > Stream > Primary Stream key. |
| **Other (RTMP)** | Server URL + stream key | Restream, Owncast, Kick, your own RTMP server. |

How it works:

- **Audio** comes from the same listen-only phone-mode call as live listening in the browser
  (AudioSocket into `Rpt(<node>,P)`): one Asterisk call per node feeds every stream and browser, it
  can never key the transmitter, and nothing in `/etc/asterisk` is changed.
- **Audio-only streams** (Broadcastify, Icecast) are encoded to MP3 with `lame` and sent with an
  Icecast source connection.
- **Video sites** (YouTube, Facebook, Twitch, RTMP) need a picture with the audio: `ffmpeg` shows a
  still picture (the allstarVCR "Live audio" card, or your own PNG/JPEG via "Use my own picture"),
  with an optional caption showing your callsign, node and who is talking right now, at
  1280x720, 10 frames/s, AAC audio. ffmpeg is not installed by default (about 100 MB): the
  Streaming tab installs it with one click (the root helper runs `apt-get install ffmpeg`), or run
  `sudo apt install ffmpeg` yourself.
- **Quiet nets stay connected:** silence is sent while nobody talks and while the node's call
  reconnects, so servers never see a gap.
- **On means on:** a stream you turn on starts again after a dashboard restart or a reboot, and
  reconnects by itself if the server or the internet drops it (after 5 s, 10 s, 20 s ... up to
  2 minutes; 5 minutes after a refused password, so a wrong password doesn't get the node banned).
- **Secrets:** passwords and stream keys are kept in `DATA_DIR/stream-secrets.json` (readable only by
  the service user), never in `db.json`, and never sent back to the browser.

Settings: `FFMPEG_BIN` (default `ffmpeg`) and `LAME_BIN` (default `lame`) if they live elsewhere.

### AllStarLink registration: HTTP or IAX (T-Mobile and other CGNAT connections)

AllStarLink normally registers nodes over HTTP. On T-Mobile Home Internet, many other cellular
connections and some CGNAT providers, other nodes then can't connect to yours. **Settings → AllStarLink
registration → Register over IAX** switches every node of the station to IAX registration, which keeps a
connection open through the provider's network (the Windows Node Builder has the same checkbox for a new
card). It uses the lines `asl-menu` already writes for each node: the HTTP one in
`rpt_http_registrations.conf` is commented out and the IAX one in `iax.conf` turned on (and back), then
both modules are reloaded; no Asterisk restart. Recording nodes added later follow the same setting. The
panel shows each node's IAX registration state and the address AllStarLink sees. Leave it off when
connections already work: AllStarLink plans to retire IAX registration at some point.

### 44Net Connect (nodes behind CGNAT)

If your internet provider uses CGNAT, you can't forward ports, so other AllStar nodes can't connect to
yours. A free [44Net Connect](https://connect.44net.cloud/) tunnel from ARDC gives the node its own public
44.x.x.x address. **Settings → 44Net Connect** sets it up (or tick it in the Windows Node Builder for a new
card), following the [AllStarLink guide](https://allstarlink.github.io/adv-topics/44net-connect):

- Paste the tunnel's WireGuard config from the portal and its private key. allstarVCR installs WireGuard,
  puts the tunnel (`wg44`) in a firewall zone (`44NetConnect`) that lets **only IAX2** in, starts it, and
  checks that the internet now sees the node at its 44.x address. If anything fails, it is undone.
- The config is never used as is: only known WireGuard settings are kept, and `PostUp`/`Table`-style
  lines (commands run as root) are refused. `DNS` is dropped, so the node keeps using your network's DNS.
- It is the portal's full tunnel: all of the node's internet traffic goes through 44Net. The dashboard,
  Cockpit and SSH stay reachable on your local network only.
- AllStarLink picks up the new address at its next registration, within about 3 minutes.
- **MTU:** how big a packet fits through the tunnel depends on the connection under it (mobile / T-Mobile
  connections fit less). Too-big packets are often dropped silently: ping and small requests work, but the
  dashboard page and SSH stall. Setup measures what fits and sets the tunnel's MTU a little below it. To
  re-check a running tunnel without restarting it (safe over SSH through the tunnel):
  `sudo bash /opt/allstarvcr/bin/wg44.sh mtu` (add `WG44_IF=wg0` for a tunnel set up by hand).
  `allstarvcr-check.sh` tests it too.

### Add-ons: hamVCR (DMR, System Fusion, P25, NXDN, D-STAR, M17)

**Settings → Add-ons** installs [hamVCR](https://hamvcr.com) with one button. hamVCR is a separate,
listen-only recorder for digital voice networks (GPL-3.0, its own project): it records a DMR talkgroup,
a Fusion room, a P25 or NXDN reflector, a D-STAR reflector module or an M17 module the way allstarVCR records AllStar nets.

- The node helper (`bin/hamvcr-addon.sh`, as root) adds hamVCR's signed apt repository, checking its key
  against a pinned fingerprint, installs the `hamvcr` package, and runs the package's own `hamvcr-setup`
  to add DVSwitch (tick **Include DMR, System Fusion, P25, NXDN and D-STAR**; Debian 12/13 only) and open its port
  in firewalld.
- hamVCR has its own page on port **8073** (**Open hamVCR**), its own password and settings. It answers on
  your local network only unless you change that in hamVCR.
- The nightly update also updates hamVCR. **Remove** uninstalls it and stops DVSwitch; its recordings
  stay in `/var/lib/hamvcr`.
- **Scheduler → Digital voice** (shown once hamVCR is installed): at set times hamVCR follows a DMR
  talkgroup, Fusion room, P25/NXDN reflector, D-STAR reflector module or M17 module, and goes back to its own setting at the end.
  Same timing as AllStar schedules (weekly or once, skip days); every run is in the Execution History.
  hamVCR has one receiver, so when two overlap the one that starts last wins. It talks to hamVCR's tune
  API on 127.0.0.1 with a token the add-on helper copies to `DATA_DIR/hamvcr-token`.


In **Scheduler → + Digital voice**, the **Browse** button under the network fields lists what hamVCR can
connect to (Fusion rooms, P25/NXDN/D-STAR/M17 reflectors, BrandMeister and TGIF talkgroups, from hamVCR
0.1.6 or newer) with search; picking one fills in the talkgroup, room or reflector and a label.

### Terminal

**Settings → Terminal** is a command line on the node in the browser, for when you'd otherwise need
SSH. Type the Linux user to log in as (for example the account you made when setting up the Pi);
it asks for **that account's own password** (the system's own `login`, as at the node's keyboard,
and logged like an SSH login), and from then on it is that user's normal shell, `sudo` included.
Type `exit` to log out. The dashboard itself never gets a shell: systemd starts a small root helper
(`allstarvcr-term.socket`) for each terminal, which only the dashboard's user can reach.

- Only from your home network (or VPN): never from a public address, even through a proxy.
- Only with a dashboard login (an admin user and password set), and it can be switched off under
  **Settings → General → Terminal**.
- System accounts (like `asterisk`, which the dashboard runs as) can't be used. At most 3 terminals
  at once; one closes after 30 minutes without typing, and closing the page ends what was running.
- Opening and closing are logged (Linux user, address, dashboard login; `login` also records it in
  the system's auth log); what you type isn't.
- Needs Python 3 (part of Raspberry Pi OS and ASL3 installs).

### Calendar and public widget (QRZ)

**Calendar** shows your scheduled connections for the next 7 days. Click a session to turn **Record** or
**Show on public widget** on or off.

**Public widget.** A small page listing where you'll be on AllStarLink this week, with "ON AIR" while you're
linked. Visitors see your timezone plus their own local time. It shows only schedules marked public.
Set it up on the Calendar page.

The widget is served by a **separate, read-only listener** that's off unless you set `PUBLIC_WIDGET_PORT`
(e.g. `8090`). It only answers `/widget`, `/widget.svg` and `/widget.json`, everything else is 404, and it's
rate-limited. Only ever expose this port, **never `APP_PORT`**.

QRZ pages are `https://`, so the widget address must be too. Good options are a **Cloudflare Tunnel** (no port
forwarding, home IP hidden) or a **reverse proxy with a certificate** (e.g. Caddy) pointing at
`http://localhost:8090`. Without a domain, forward the widget port and use the plain-HTTP **link button**
code instead of the iframe.

### Security

- The dashboard **only answers on private addresses**: localhost, your LAN, and VPN ranges such as
  Tailscale (100.64.0.0/10). Requests that reach the node through a public address (for example a 44Net
  address or a global IPv6 address) get `403`, even before the login check.
- `ALLOW_PUBLIC_DASHBOARD=true` lifts that rule, leaving only the password. `DASHBOARD_ALLOW_IPS` allows just
  your own remote addresses instead.
- The live status and audio WebSockets only accept browsers on the dashboard's own address, so another
  web page can't open them in the background (WebSockets aren't covered by the browser's same-origin
  rules). Behind a reverse proxy that rewrites the Host header, add the address you browse to to
  `DASHBOARD_ALLOWED_ORIGINS`. Clients that aren't browsers (no Origin header) still need the login.
- For remote access, use a VPN, or an SSH tunnel:
  `ssh -L 8080:localhost:8080 <user>@<node>`, then browse to `http://localhost:8080`.
- `.env` holds your passwords. It's created readable only by its owner and ignored by git.

### Automatic updates (optional)

If you said yes during `install.sh`, two nightly jobs run, both designed not to break anything:

| Time | What |
|---|---|
| 4:00 AM | **Debian security updates only** (`unattended-upgrades`). Nothing from AllStarLink or other third-party repos. Asterisk/ASL/DAHDI packages are blocked, and it **never reboots**. |
| 4:30 AM | **The dashboard**: newest Node.js in the same major line (checksum-verified) and npm minor/patch fixes. It restarts only if something changed, health-checks, and **rolls back** on failure. It skips the night if a recording is running. New allstarVCR releases come from the apt repository; if it isn't reachable yet, its source waits in `/etc/allstarvcr/` (so `apt update` shows no errors) and is turned on automatically the first night it answers. |

The footer shows the last results. A header warning appears when a reboot is needed or when Asterisk is still
running replaced libraries. Neither happens automatically, so you can pick a time with no net running.


### Beta testing

Beta testers get builds of upcoming features before they're released. The project owner gives each
tester a code (one per tester). On the node: **Updates** (the footer link) → **Beta testing** → *Have
a beta tester code?* → paste it → **Join**. allstarVCR checks the code with the update server, keeps
it in a file only root can read, and installs the newest beta build.

- A joined node installs beta builds **and** normal releases, whichever is newer, the usual way
  (4:30 AM or **Update now**). A beta is numbered `<version>+beta.<date>`, so the next real release
  replaces it by itself.
- **Leave beta testing** (same place) goes back to the current release right away.
- If a tester's code is withdrawn, their node simply continues with normal releases.

For the project owner, on the server that hosts apt.allstarvcr.com:

```bash
./beta-tester.sh add kd0abc        # prints the code to send them (once)
./beta-tester.sh list
./beta-tester.sh remove kd0abc
./publish.sh --beta streaming      # a beta build of a branch, for testers only
```

A branch released as a beta should be up to date with `main` (it carries the updater and helper
code the testers' nodes run).
### Help: the user guide in the dashboard

**Help** in the main menu is the user guide, laid out like the Help of a desktop program: **Contents**,
an A to Z **Index** and **Search** on the left, the guide on the right. It is part of the program, so it
works with no internet and updates with the dashboard. A link can open one part of it, for example
`http://node123456.local:8080/help#net-guide`.

The text is one Markdown file, `frontend/src/help/user-guide.md`, read through `frontend/src/lib/guide.js`.
The guide page on allstarvcr.com is made from the same file, so the two stay in step:

```bash
node tools/build-guide-page.mjs guide.html             # a whole page
node tools/build-guide-page.mjs --fragment guide.html  # only the article, for a site with its own layout
```

Three comments in the Markdown steer it: `<!-- web-only -->` … `<!-- /web-only -->` (the install steps: on
the website, not in the dashboard), `<!-- app-only -->` … `<!-- /app-only -->`, and
`<!-- index: Term; Main, sub -->` under a heading for extra index entries (`index-only:` keeps the heading
itself out of the index). When a feature changes, change its part of the guide in the same commit.

### Net Guide JSON

Export/Import uses this shape (`days`: 0 = Sunday … 6 = Saturday; `start` is 24-hour time in your
`TIMEZONE`):

```json
{
  "version": 1,
  "timezone": "America/Chicago",
  "nets": [
    {
      "name": "Tuesday Night Tech Net",
      "netControl": "N0CALL",
      "description": "Antennas, SDR, and Q&A.",
      "node": "2000",
      "hub": "Example Hub",
      "hubCallsign": "W0XYZ",
      "days": [2],
      "start": "19:30",
      "duration": 60,
      "category": "technical",
      "website": "https://example.org/tech-net"
    }
  ]
}
```

Categories: `general`, `emergency`, `weather`, `technical`, `traffic`, `social`, `swap`, `other`.
For nets on specific dates (e.g. monthly), use `"dates": ["2026-12-05", "2027-01-02"]` with `"days": []`.
**Merge** updates nets that have the same `id`; **Replace** swaps out the whole list.

### REST / WebSocket API

| Method | Path | |
|---|---|---|
| GET | `/api/health` | liveness check (no auth) |
| GET | `/api/config` · `/api/status` | station config (callsign, node, timezone) · live node status |
| POST | `/api/node/connect` `{node, mode, localNode}` | `mode`: `transceive` \| `monitor`; `localNode` (optional) picks which of your nodes links; recording nodes always monitor |
| POST | `/api/node/disconnect` `{node, localNode}` · `/api/node/disconnect-all` `{localNode}` | |
| GET | `/api/nodes` · POST `/api/nodes/add` `{number, password}` · DELETE `/api/nodes/:number` | recording nodes (Settings → Nodes) |
| PUT | `/api/nodes/:number` `{label}` · POST `/api/nodes/restart` | rename · restart Asterisk now |
| GET | `/api/map` · PUT `/api/map/location` `{value}` | network map data · set this node's grid square or `lat, lon` (empty clears) |
| POST | `/api/system/restart-asterisk` · `/api/system/reboot` `{force}` | restart Asterisk / reboot; 409 with `busyReason` while busy unless `force` |
| POST | `/api/listen/tune` `{node}` | link a net for listening; returns `{localNode, autoLinked, hold}` |
| POST | `/api/listen/release` `{hold}` | stop listening: drops the link Play made, unless a listener, recording or schedule still uses it |
| GET | `/api/lookup/:node` | astdb + the AllStarLink API |
| POST | `/api/logout` | Forget this browser's saved login cookie |
| CRUD | `/api/favorites` · `/api/schedules` · `/api/nets` | GET list, POST, PUT `/:id`, DELETE `/:id` |
| POST | `/api/schedules/:id/run` `{action}` | run connect/disconnect now |
| GET/DELETE | `/api/history` | execution log |
| GET | `/api/nets-export` · POST `/api/nets-import` `{nets, replace}` | |
| GET/PUT | `/api/qso1` `{enabled}` · POST `/api/qso1/sync` · `/api/qso1/unhide` · DELETE `/api/qso1` | QSO1 sync |
| GET | `/api/recordings` · POST `/api/recordings/start` · `/api/recordings/:id/stop` | |
| PUT/DELETE | `/api/recordings/:id` · GET `/api/recordings/:id/audio` · PUT `/api/recordings-settings` | |
| GET | `/api/announcements` · `/api/announcements/scripts` · `/api/announcements/:id/audio` | library · example scripts · WAV |
| POST | `/api/announcements?title=&name=&source=` (audio body) · `/api/announcements/tts` `{title, text, voice, speaker, speed}` | add from audio · speak text |
| PUT/DELETE | `/api/announcements/:id` `{title, description}` | |
| POST | `/api/announcements/:id/play` `{node, mode, wait}` | `mode`: `local` \| `global` |
| GET | `/api/tts` · POST `/api/tts/install` · POST/DELETE `/api/tts/voices/:id` · POST `/api/tts/preview` `{voice, speaker, speed, text}` | text to speech status · install · voices · a sample (WAV, not saved) |
| CRUD | `/api/announceSchedules` · POST `/api/announceSchedules/:id/run` | announcement schedules · play now |
| GET | `/api/calendar?days=7` | sessions over the next N days |
| GET/PUT | `/api/widget` · GET `/api/widget/render` | public widget settings · preview |
| GET | `/api/system` | update status, reboot needed, stale Asterisk libraries |
| WS | `/ws` | pushes `hello`, `status`, `favstats`, `history`, `changed`, `config` |

---

## Development

```bash
cd backend && npm install && npm run dev       # AMI_MOCK=true (simulated node) on :8080
cd frontend && npm install && npm run dev      # Vite on :5173, proxies /api and /ws
cd backend && npm test                         # unit tests
```

Project layout:

```
allstarVCR/
├── windows/                 Node Builder: Windows app that writes a ready-to-run Pi card
├── deploy/pi-*.sh           Pi first boot: configure the ASL node, install allstarVCR
├── setup.sh                 interactive settings → .env
├── install.sh               bare-metal install (systemd)
├── deploy/allstarvcr.service.example
├── Dockerfile · docker-compose.yml · .env.example
├── bin/update-dashboard.sh  nightly self-update (optional)
├── backend/
│   ├── server.js            Express REST API, WebSocket push, wiring
│   ├── src/
│   │   ├── settings.js      settings schema, .env read/write, validation
│   │   ├── config.js        settings → runtime config
│   │   ├── setup-server.js  first-run web wizard
│   │   ├── ami.js           AMI client · mock-ami.js simulated node
│   │   ├── node-control.js  status polling + connect/disconnect
│   │   ├── scheduler.js     cron jobs (connect/disconnect/pre-drop/record)
│   │   └── …                nodedb, recorder, qso1, widget, time, validate, store
│   └── test/
└── frontend/src/            Vue 3 + Tailwind (views, components, lib)
```
