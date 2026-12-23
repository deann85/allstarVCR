# AllStarVCR user guide

AllStarVCR is a free web dashboard for AllStarLink 3 nodes. Think of it as a TV guide and a VCR for your node. You can see which nets are on, connect with one click, record nets and play them back, listen and talk from a browser, and schedule all of it.

This guide walks through each feature in short steps. Examples use the made-up node number 123456.

<!-- app-only -->
Installing a new node? The install steps are on allstarvcr.com.
<!-- /app-only -->

## Getting started
<!-- index: First steps -->

<!-- web-only -->
### What you need
<!-- index: Requirements; Raspberry Pi, which models work; Node password -->

- A Raspberry Pi 4 or 5, or a 64-bit PC. A Pi 3 or Zero 2 W is enough for one node with light use.
- AllStarLink 3 on 64-bit Debian 12 or 13. The installers below set this up for you when you start fresh.
- Your AllStarLink node number and node password from the AllStarLink portal. The node password is not your portal login.
- A computer, tablet or phone on the same home network, to open the dashboard.

### Pick a way to install
<!-- index: Installing -->

| You have | Use | What happens |
|---|---|---|
| A Raspberry Pi and a Windows PC | Windows Node Builder | You fill in one form and write an SD card. The Pi sets itself up in 30 to 45 minutes. |
| An old 64-bit PC | USB installer | You start the PC from a USB drive and it becomes a node. |
| A node already running AllStarLink 3 | One-line install | You paste one command on the node and finish in the browser. |

All three come from the install page on allstarvcr.com.

### Raspberry Pi with the Windows Node Builder
<!-- index: Installing, on a Raspberry Pi; Node Builder; SD card -->

1. Install Raspberry Pi Imager, version 2.0 or newer, on a Windows 10 or 11 PC.
2. Unzip the whole Node Builder folder. Double-click **Start-NodeBuilder.cmd** and choose **Yes** when Windows asks.
3. Fill in the form: call sign, node number, node password, node type, a login for the Pi, your Wi-Fi details and a dashboard login and password. Leave **Use Wi-Fi** off if the Pi will be on an Ethernet cable.
4. Insert a microSD card of 8 GB or more and pick it in the list. Everything on the card is erased.
5. Tick the box that says you understand the card will be erased, then click **Write card**. Writing takes 5 to 15 minutes.
6. Put the card in the Pi and power it on. Wait 30 to 45 minutes. The Pi restarts a few times, so don't unplug it.
7. Open the dashboard address shown at the end. It is also saved in a text file on your Desktop.

On T-Mobile Home Internet or another cellular connection, tick the box for registering over IAX in the form. You can change it later in the dashboard.

### Old PC with the USB installer
<!-- index: Installing, on an old PC; USB installer -->

1. In the PC's BIOS setup, set the storage mode to AHCI. Turn Secure Boot off if the PC won't start from the USB drive.
2. Write the installer image to a USB drive of 4 GB or more with balenaEtcher or Rufus.
3. Start the PC from the drive and choose **Install allstarVCR node**.
4. Confirm which disk to use. The PC's whole disk is erased.
5. Wait 15 to 30 minutes. The progress bar can sit at about 14 percent for a long time, which is normal. Remove the USB drive when the PC restarts.
6. Answer the setup questions on the PC's own screen: a login password, call sign, node number and password, node type, time zone, dashboard login and a name for the computer. The PC must be online for this part.
7. Open the dashboard from another computer at the address the setup screen shows.

For a PC with no screen or keyboard, use the Windows Node Builder instead and choose **PC (USB drive)** at the top of its form.

### A node that already runs AllStarLink 3
<!-- index: Installing, on a node you already have; Initial Node Setup; AMI login -->

1. Follow the install page on allstarvcr.com. It explains the node login AllStarVCR uses (called AMI) and gives one command to paste on the node.
2. Open the node in a web browser on port 8080. The **Initial Node Setup** page appears.
3. Fill in your call sign, node number and time zone.
4. Fill in the AMI login, then click **Test AMI login** and wait for the message that it works.
5. Choose a dashboard login name and a password of at least 8 characters.
6. Click **Save and start the dashboard**. The dashboard opens by itself a few seconds later.

Bringing a node back? If you have an AllStarVCR backup, the setup page can restore it so you don't fill in the form. Plug in the USB drive that holds the backup, or click **Restore from a file…**, then click **Restore** beside the backup.
<!-- /web-only -->

### Open the dashboard
<!-- index: Dashboard, opening; Address of the dashboard; Logging in; Logging out; Port 8080 -->

- The address is your node's name, then .local, then port 8080. For node 123456 that is `http://node123456.local:8080`.
- If that doesn't open, find the node's IP address in your router's device list and use it with port 8080.
- Log in with the dashboard login you chose. Your browser is remembered for a year.
- To log out — for example on a shared computer — go to Settings > General > Station and click **Log out**. The dashboard is locked on that browser until the login is entered again.

### Find your way around
<!-- index: Main menu; Top bar; Status dot; Settings tabs; Clock, 12 or 24 hour -->

| Where | What is there |
|---|---|
| Main menu | Dashboard, Map, Scheduler, Net Guide, Calendar, Recordings, Themes, Settings, Help |
| Top bar, left | A status dot, your call sign and your node number |
| Top bar, right | Listen, Talk, the headphones button, the 12H/24H switch and the clock |
| Bottom of the page | The version and a status line about updates. Click it to open Updates. |
| Settings tabs | General, Announcements, Streaming, TV Station, Weather, Radio, Backup, Speakerphone & PTT, Add-ons, Terminal |

The status dot is green when the dashboard is connected, glows red while the node is keyed, and pulses red when the connection is lost.

## Connecting to nodes
<!-- index: Linking to another node -->

### Quick Connect
<!-- index: Connecting, to a node number; Monitor (listen only); Disconnecting; Disconnect All -->

1. On the Dashboard, type a node number in **Quick Connect**. After four digits it shows who the node is and whether it is online.
2. Click **Connect** to talk and listen, or **Monitor** to listen only.
3. Click **Disconnect** to drop that node. **Disconnect All** asks you to click again to confirm.

Click the star beside the number to save the node as a favorite.

### Connected Nodes
<!-- index: Who is talking; Dropping a link; Links, list of -->

This table lists every node linked to yours, who is talking right now, how long each has been connected and when it last keyed up.

- **→ MON** switches a link to listen only. **→ TX** switches it back to two-way.
- **Drop** disconnects that node.

### When your node is already linked
<!-- index: A net looks active (message); This node is already linked (message); Local monitor; Bridging two nets, avoiding -->

AllStar passes audio between all linked nodes. If you connect a second node while a net may be running, AllStarVCR stops and asks first. The box is titled **A net looks active** or **This node is already linked**.

- **Listen here only (local monitor):** you hear the new node on your node only. It is never passed to the other links, and you can't talk to it.
- **Cancel:** nothing is linked.
- **Link them anyway:** the nodes are joined and hear each other.

### Favorites
<!-- index: Speed Dial; Folders, for favorites; Star button -->

Favorites sit at the bottom of the Dashboard under **Favorites · Speed Dial**.

- **Add one:** type the node number and an optional label in **Add favorite**, then click **+ Add**. Or click the star beside any node in the dashboard.
- **Use one:** click **Connect**, **Monitor** or **Drop** on its card. Badges show whether it is online, offline or keyed.
- **Rename one:** click the pencil.
- **Color or folder:** click the round dot beside the number.
- **Cards or List:** switch between large cards and a compact list.
- **Organize:** drag favorites into order, sort them, make folders with **+ Folder**, give colors a meaning, or remove a favorite with the X. Click **Done** when finished.

## Listening and talking
<!-- index: Audio in the browser -->

### Listen
<!-- index-only: Listening in the browser; Volume -->

1. Click **Listen** in the top bar on any page.
2. Set the volume with the slider. Above 100 percent boosts quiet audio.
3. Click the stop button to end.

Listen never transmits. It keeps playing as you move between pages. On a phone it keeps playing with the screen locked.

### Talk
<!-- index-only: Talking from the browser; Transmitting from the browser; TX button; Space bar; Secure address (https); Microphone; Not private warning -->

Talk needs a dashboard login and a secure (https) address. Set that up once:

1. Go to Settings > General > **Secure address (https)** and turn on **Use https**.
2. Each computer or phone shows a not-private warning once. Choose Advanced, then Proceed.

Nodes made with the Node Builder's https option already have this.

To talk:

1. Click **Talk** in the top bar and allow the microphone.
2. When it shows **TX armed**, hold the Space bar or hold the round **TX** button, and talk. Let go to stop.
3. Prefer not to hold? Use **Tap on / tap off**.
4. Click the X to turn Talk off.

Good to know:

- One person can talk at a time. Others see Busy.
- A transmission is cut off after 3 minutes. Change that, or turn Talk off, under Settings > General > **Talk from the browser**.
- You are the control operator, so identify as usual.

### Speakerphone and PTT button
<!-- index: PTT button; Push to talk button; Headphones button; Bluetooth speakerphone; USB speakerphone; Speaker mic; COM port -->

Use a Bluetooth or USB speakerphone, or a speaker mic, with its own push-to-talk button. This works in Chrome or Edge on a computer. It does not work in Safari or Firefox, or on an iPhone or iPad.

Set it up once on each computer, under Settings > **Speakerphone & PTT**:

1. Under **1 · Sound through the speakerphone**, click **Show the names**, then choose your speakerphone for both Listen and Talk.
2. Under **2 · PTT button**, click **Pair the PTT button** and press the button on the speakerphone within 30 seconds.
3. Choose how the button should work: **hold to talk** or **press on / press off**.
4. If the button isn't found, click **Pick the speakerphone…** for a USB device or **Pick the Bluetooth serial port…** for Bluetooth. Windows often lists two ports for one device. If the first doesn't work, try the other.

Every day after that, click the headphones button in the top bar to turn Listen and Talk on together.

The pairing is remembered in that browser only, so each computer keeps its own. Use **Pair a different button** or **Forget this button** to change it.

## Net Guide
<!-- index: Nets, finding; TV guide of nets -->

The Net Guide is a TV-guide grid of nets. Each row is a node and each column is half an hour. Listings come from the QSO One net directory, plus any nets you add yourself.

### Browse the guide
<!-- index: On the Air Now; Up Next; Searching for a net -->

- Switch between **Day** and **Month** at the top.
- Use the arrows or the 7-day strip to change the day.
- Type in the search box to find a net, node or net control station.
- Filter with **All**, **Mine** or **QSO1**, or tick **Favorites only**.
- **On the Air Now** and **Up Next** show what is running and what is coming.
- Click any net to open its details.

### Listen to a net in your browser
<!-- index: Listening, to a net from the guide; Play button -->

Click the round play button beside a net. AllStarVCR links the net in listen-only mode and plays it in your browser. Click the button again to stop.

### Connect to a net now
<!-- index: Connecting, to a net; Tune -->

Open the net's details and look under **Tune**.

- **Tune / Connect** links two-way.
- **Monitor** links listen only.
- **Disconnect** drops it.

### Auto-Tune: connect by itself every week
<!-- index: Auto-Tune; Connecting, automatically every week -->

1. Open the net's details and find **Auto-Tune**.
2. Choose **Transceive** or **Monitor**.
3. Choose when to connect: at the start, or 2, 5, 10 or 15 minutes early.
4. Leave **disconnect at end** ticked. Tick **record** if you want a recording too.
5. Click **Once** for one airing or **Every week** for all of them.

### Record a net from the guide
<!-- index: Recording, a net from the guide; Recording, every week; Record dot -->

Every net has a small red record dot.

- **Net on the air:** click the dot to record now, until the net ends.
- **Upcoming net:** click the dot to record that one airing. Click it again to cancel.
- **Every week:** open the net's details and click **Record every week**.

Recording is listen only. If you aren't tuned to the net, it connects in monitor mode for the recording.

### Add your own net
<!-- index: Nets, adding your own -->

1. Click **+ Add Net**.
2. Fill in **Net Name** and **Node #**.
3. Pick the days, the start time and the length.
4. Click **Add Net**.

### The QSO1 directory
<!-- index: QSO One; Nets, imported list; Export and import nets -->

Click **QSO1 Directory** to manage the imported net list.

- The switch turns the daily sync on or off. It runs at 3:30 AM.
- **Sync now** updates right away.
- If you edit an imported net, your version is kept and it stops updating.
- A net you delete stays deleted until you click **Restore deleted**.

**Export JSON** and **Import JSON** save your nets to a file or load them from one.

## Scheduler
<!-- index: Schedules; Timed connections -->

The Scheduler connects and disconnects your node by the clock, with or without a recording.

### Schedule a connection
<!-- index: Connecting, on a schedule; Recording, on a schedule; New Schedule -->

1. Click **+ New Schedule**.
2. Fill in **Target Node** and a **Friendly Label**.
3. Choose the **Connection Type**: Transceive or Monitor Only.
4. Set **Connect at** and **Disconnect at**. Untick the disconnect time to stay connected.
5. Under **Repeat**, choose Weekly and pick the days, or choose One time.
6. Tick **Record this connection** if you want it recorded.
7. Click **Create Schedule**.

Each schedule in the list has **Run**, **Stop**, **Edit** and **Delete** buttons.

How schedules behave:

- A connection that fails is tried three times.
- A net that is already linked is left alone.
- The previous scheduled link is dropped one minute before the next one starts, so two nets never play over each other.

You can change these under Settings > General > **Scheduler**.

### Two nets at the same time
<!-- index: Overlapping nets; Clash between two nets -->

If a new schedule would run while another scheduled net is still on, a box titled **Two nets at the same time** shows the clash. Choose **Don't add it** or **Add it anyway**.

### Coverage: find gaps and overlaps
<!-- index: Coverage; Gaps in the schedule; Skip a net for one day -->

Click the **Coverage** tab. For each day it shows when a net is scheduled, where nothing is playing and where two nets overlap.

- **Fill a gap:** click **+ Add a net here**, or open the list of Net Guide nets that fit and click **Add every week** or **This day only**.
- **Fix an overlap:** click **Skip** for one of the nets on that date. **Undo** brings it back.

### Nets that went quiet
<!-- index: Quiet nets; Empty recordings -->

When a scheduled recording hears nobody twice in a row, the net is listed at the top of the Scheduler as a possible replacement. It may have moved, changed node or ended.

### Moving from cron
<!-- index: Cron jobs, importing -->

If your node already connects to nets with cron jobs, click **Import cron jobs** to bring them in. **Undo** reverses the import.

### History
<!-- index-only: Execution History; Schedules, what ran -->

**Execution History** at the bottom lists what ran and how it went. Skipped announcements show here too.

## Calendar and the public schedule widget

### Calendar
<!-- index-only: Agenda; Week view of sessions -->

The Calendar shows the next 7 days of scheduled sessions as a grid, with an **Agenda** list. Click a session to record it, show it on the public widget, or open it in the Scheduler.

### Where to find me: a widget for your QRZ page
<!-- index: QRZ page widget; Public schedule widget; Widget; Port 8090; Port forwarding -->

The widget shows other hams which nets you'll be on.

1. In the **Public widget · QRZ page** panel, tick **Publish my schedule**.
2. Fill in your call sign and a title. Choose 3, 7 or 14 days, a dark or light look, and whether to show your node number.
3. Click **Save widget settings** and check the preview.
4. Click **Copy** on one of the three versions: a link button, an embedded schedule or an image.
5. On QRZ, edit your biography, switch to HTML source mode, paste and save.

The widget uses its own port, 8090. That is the only port to open to the internet. Never forward port 8080. That is the dashboard, which can key your radio.

## Recordings
<!-- index: VCR; MP3 files -->

### Record right now
<!-- index: Recording, right now; Net Recorder -->

1. On the Dashboard, find **Net Recorder**.
2. Type a label if you like, and pick the longest it may run. This is a safety stop in case you forget.
3. Click **Record**. Click **Stop** when you're done.

Recording only listens. It captures what your node hears and never keys the transmitter. Recordings are MP3 files of about 11 MB an hour.

### Play a recording
<!-- index: Playing a recording; Talker timeline; Playback speed; Dead air, trimming -->

Open **Recordings**. Each net has its own folder.

- The **Talker timeline** shows who spoke and when.
- **Previous transmission** and **Next transmission** jump between speakers.
- Speed runs from 1× to 2×.
- A table lists every transmission with its node, call sign and length.

Playback is in your browser only. Nothing is replayed on the air. Dead air before, after and during the net is trimmed for you. Change that under Settings > General > **Recorder**.

### Keep them tidy
<!-- index-only: Recordings, renaming; Recordings, locking; Recordings, downloading; Recordings, deleting; Folders, for recordings -->

- Click a title to rename it.
- Click **Lock** to protect a recording from clean-up.
- **Download** saves the MP3 to your computer.
- **Delete**, then **Confirm delete**, removes it.
- Use the folder list to move a recording, or choose **New folder…**.

### Storage and clean-up
<!-- index: USB drive, for recordings; Auto-clean; Disk space; Eject a USB drive -->

The **Storage** panel shows where recordings are kept.

- **USB drive:** plug one into the node and click **Use for recordings**. Click **Eject** before you unplug it.
- **Auto-clean:** delete recordings older than a set age, keep the total under a set size, or keep a set amount of space free. Locked recordings are never deleted. The rule applies right away.

### Record several nets at once
<!-- index: Recording nodes; Recording, two nets at once; Nodes, adding a recording node -->

A recording node is an extra node number with no radio. It only listens, so it can record one net while your main node is busy with another.

1. In the AllStarLink portal, request another node number on the same server as your main node.
2. Go to Settings > General > **Nodes** and click **+ Add a recording node**.
3. Type the new number and click **Add node**.
4. Asterisk needs one restart. AllStarVCR does it when nothing is going on, or you can click **Restart now**. Links drop for about half a minute.

After that, schedules and recordings can use any free recording node.

## Announcements
<!-- index: Spoken messages; Net reminders -->

Announcements are spoken messages your node plays on a schedule, such as a net reminder. Find them under Settings > **Announcements**.

### Make one
<!-- index-only: Announcements, making; Text to speech; Voices; Recording your own announcement; Importing a sound file -->

- **Type it:** the node reads your text aloud. The first time, click **Install text to speech** (about 110 MB). Start from an example or type your own, pick a voice, click **Try this voice**, give it a title and click **Create announcement**.
- **Record it:** click **Start recording**, speak, click **Stop**, then **Save to library**. This needs the secure (https) address.
- **Import a file:** upload a WAV, MP3, OGG, M4A or FLAC file up to 10 minutes long.

### Test it
<!-- index-only: Announcements, testing; Test Play -->

In the **Library**, choose **This node only** or **This node and its links**, then click **Test Play**. It plays on the air immediately, so check which one is selected first.

### Schedule it
<!-- index-only: Announcements, scheduling -->

1. Open the Scheduler and click **+ Announcement**.
2. Pick the announcement and who hears it.
3. Set **Play at**, and a repeat if you want one.

An announcement waits until the channel has been quiet for 5 seconds, so it never cuts into a conversation. If the channel stays busy for 3 minutes, that play is skipped and noted in the history.

## Map
<!-- index: Web view of links; Grid square; Location of your node -->

The **Map** page shows your node and everything linked to it, live.

- **Map** draws nodes on a world map. **Web** draws them as rings around your station, including nodes with no known location.
- Green is a two-way link, blue is listen only, and red means transmitting.
- Drag to move and scroll to zoom. **Fit** shows everything.
- Click a dot for its details. From there you can **Connect**, **Monitor** or **Disconnect**.

The first time, the map asks where your node is. Type a grid square such as EM85, or a latitude and longitude, and click **Save**. A grid square is enough and keeps your exact address private.

## Streaming
<!-- index: Broadcastify; YouTube Live; Facebook Live; Twitch; Icecast; RTMP; ffmpeg; Stream key -->

Send your node's audio to a streaming service. Find it under Settings > **Streaming**.

1. Click **+ Add a stream**.
2. Pick a destination: Broadcastify, YouTube Live, Facebook Live, Twitch, an Icecast server, another RTMP service, or TV / Chromecast.
3. Fill in the address and stream key your streaming service gives you, then click **Add stream**.
4. Flip the stream's switch on. The card shows Off, Starting, Live, Reconnecting or Problem.

Good to know:

- Video destinations need one extra program. Click **Install ffmpeg** (about 100 MB) when asked.
- YouTube Live is the only video destination tested so far.
- For the picture, choose the AllStarVCR card, your own picture, or the weather and nets picture. The weather and nets picture needs a PC-class node.

## TV Station
<!-- index: Control room; Ads and sponsor spots; Programs; News ticker; Captions; Station logo; As-run log; Radar -->

TV Station turns your video stream into a small TV channel, with weather, a clock, net listings and sponsor or program breaks. Find it under Settings > **TV Station**.

| Tab | What you do there |
|---|---|
| Control room | Start a break now, skip what's on, or put up a caption or a full-screen slate |
| Ads | Add sponsor spots with dates, days, hours and plays per hour |
| Programs | Add a program that runs at a set time or when a net starts |
| On screen | Captions, a news ticker and a station logo |
| Weather | National Weather Service forecasts and radar, lower 48 states only |
| Picture | Size and smoothness. On a Raspberry Pi keep 720p at 15 frames a second. |
| Library | Add pictures and videos. Add from YouTube only videos you're allowed to rebroadcast. |
| As-run log | What played and when, kept for a year, with a CSV download |

The Library is not included in backups.

### Show it on a TV
<!-- index: Chromecast; TV, showing the picture on; Casting to a TV; VLC; Smart TV; Vizio; Samsung TV; LG TV; Roku; Fire TV; DLNA -->

1. Under Settings > Streaming, add a **TV / Chromecast (HLS)** stream and turn it on.
2. On its card, click **Find TVs**.
3. Click **Show on this TV**. Click **Stop** to end.

The TV must be switched on and on the same network as the node (not a guest Wi-Fi). Nothing is installed on the TV.

| TV | Is it found? |
|---|---|
| Chromecast, Google TV, Android TV (Sony, TCL, Hisense and others) | Yes |
| Vizio SmartCast | Yes: it has Chromecast built in. Finish the TV's SmartCast setup first. |
| Samsung, LG and other smart TVs | Usually, as a "smart TV (DLNA)". Allow other devices to connect in the TV's network settings. Some models refuse a live stream. |
| Roku, Fire TV, Apple TV | No. Install a player app such as VLC on it and open the video address from the card. |

Showing on a TV is still a test: tell us which TV you tried and whether it played. The card also gives a video address for VLC and smart TV apps, and a picture-only page for a TV's web browser.

## Weather
<!-- index: Weather station; Ecowitt; Ambient Weather; APRS -->

Find it under Settings > **Weather**.

- **Dashboard card:** turn the weather card on the Dashboard on or off.
- **Your own weather station:** use an Ecowitt or Ambient console, or a nearby APRS station. **Find stations near me** lists them.
- **On APRS:** list your node, and your weather station's readings, on the APRS map. This goes over the internet, not on the air. Your exact position becomes public.

Weather uses the location you set on the Map page.

## Digital voice with hamVCR (add-on)
<!-- index: hamVCR; DMR; System Fusion (YSF); D-STAR; P25; NXDN; M17; Add-ons -->

hamVCR records DMR, System Fusion, D-STAR, P25, NXDN and M17 the way AllStarVCR records AllStar. It only listens.

### Install it
<!-- index-only: hamVCR, installing; Port 8073 -->

1. Go to Settings > **Add-ons**.
2. Leave the box for DMR, System Fusion, P25, NXDN and D-STAR ticked. Untick it to record M17 only.
3. Click **Install hamVCR** and wait a few minutes. It takes longer on a Raspberry Pi.
4. Click **Open hamVCR**. It has its own page on port 8073.
5. The first time, set its password and pick the network and talkgroup to record.

### Use it from AllStarVCR
<!-- index-only: Digital voice card; Talkgroups, scheduling; Play on the radio -->

- The Dashboard gains a **Digital voice** card that shows what hamVCR is linked to and who is talking.
- In the Scheduler, click **+ Digital voice** to schedule a talkgroup, room or reflector. **Browse** helps you find one.
- **Play on the radio** on the Digital voice card sends what hamVCR hears out over your node's radio. Read the warning on screen first. Your radio transmits it, and you are the control operator.

## Themes and club branding

### Themes
<!-- index-only: Colors, changing; Dark and light looks; High contrast; Night vision; Text size; Sharing a theme; Clearing the browser cache; Theme, on one browser only -->

Open **Themes** and click any of the 21 built-in looks to use it. There are dark, light, colorful and retro themes, plus High contrast, Night vision and Field day.

- Your theme is saved on the node, so every computer and phone that opens the dashboard gets it, even after clearing the browser. To use a different theme on one phone or computer, tick **Use a different theme on this browser only**.
- Click **Customize** under a theme to make your own. Pick colors, lettering, corners, text size and brightness while you watch the preview, then click **Save and use**.
- **Share** copies a code for a friend. To use a friend's code, paste it in the box under the theme list and click **Open it**.

### Club branding
<!-- index: Branding pack; Club logo and colors -->

A branding pack puts your club's logo, name and colors on the dashboard, the TV picture and the public widget.

1. Go to Settings > General > **Club branding**.
2. Type your club's code and click **Apply**. Or click **Import a branding pack** and choose the pack file your club was given.

Click **Remove** to go back to the standard look. Packs are made for each club. See allstarvcr.com for how to get one.

## Looking after your node
<!-- index: Maintenance -->

### Backup and restore
<!-- index: Backups; Restoring a backup; USB drive, for backups; Moving to a new SD card -->

Find it under Settings > **Backup**. A backup holds everything needed to bring the node back on a new SD card or another computer: the node's AllStarLink settings and the dashboard's settings, favorites, schedules, nets and announcements. Recordings are not in it.

Backups include your node's passwords. Keep the drive or file somewhere safe and don't share it.

- **Back up now:** click the button for the USB drive plugged into the node, or click **Download a backup** to save it on your computer.
- **Automatic backups:** choose every day or every week, and how many to keep. This needs a USB drive left in the node.
- **Restore:** click **Restore…** beside a backup, or **Restore from a file…**. Tick **I understand, restore it**, then click **Restore**. The node restarts and the page comes back in about a minute.

The way the node was just before a restore is saved first, so you can go back.

### Updates
<!-- index: Updating AllStarVCR; Check now; Update now; Fix the clock; Clock, wrong time; Reload after an update; Security fixes -->

Updates install by themselves overnight: Debian security fixes at 4:00 AM and AllStarVCR at 4:30 AM. The dashboard is checked after each update and rolled back if it doesn't come up. Nothing ever reboots on its own.

To look or to update sooner, click the status line at the bottom of the page. A warning chip appears in the top bar when something needs you.

- **Check now** looks for a new version. **Update now** installs it.
- **Fix the clock** appears when the node's clock is wrong. A wrong clock makes schedules run at the wrong time.
- If a reboot or an Asterisk restart is needed, the box says so. Do it between nets.

After an update, a bar at the top asks you to click **Reload**.

### Beta testing
<!-- index: Beta tester code; Leaving beta testing -->

Beta testers get new features early.

1. Open the Updates box and click **Have a beta tester code?**
2. Paste your code and click **Join**.

Click **Leave beta testing** to go back to normal releases.

### Remote help
<!-- index: Support from the developer; Help from the developer; Past sessions -->

If something needs fixing, you can let the AllStarVCR developer log in to your node for up to 2 hours.

1. Go to Settings > General > **Remote help** and click **Get remote help…**
2. Read the notice and click **Turn on remote help**.
3. Give the developer the code shown on screen.
4. Click **End remote help now** whenever you like. It also ends by itself after 2 hours.

Nothing needs opening on your router. A bar across every page shows while remote help is on. Afterwards, **Past sessions** lists every command that was typed. Only turn it on when you asked for help.

### Restart or reboot
<!-- index: Restart Asterisk; Reboot node; Power -->

Go to Settings > General > Station > **Power**.

- **Restart Asterisk:** links drop for about half a minute, then reconnect. The dashboard stays up.
- **Reboot node:** the whole computer restarts. The page comes back by itself in a minute or two.

Both check what the node is doing first and warn you if something would be cut off.

### Terminal
<!-- index: Command line; Linux login -->

Settings > **Terminal** gives you a command line on the node in your browser. Type a Linux user name, click **Open terminal** and enter that account's own password.

- It works from your home network only.
- Up to 3 can be open at once. Each closes after 30 minutes without typing.
- To switch it off, go to Settings > General > **Terminal**.

### Recommended settings
<!-- index: Settings, putting back; Reset a setting -->

Every setting on the General tab shows its recommended value, and changes apply right away. Click the reset link under a setting to put it back.

## Radio setup
<!-- index: USB radio interface; Receive level; Transmit level; Test tone; Frequency and tone; SHARI; HotSpotRadio-USB; Audio levels -->

Settings > **Radio** sets up the USB radio interface on a node that has a radio.

1. Choose your radio interface from the list and click **Fill in its settings**.
2. Click **Check radio** and read the results.
3. Under Receive, key up a handheld on your node's frequency and talk normally. Move **Receive level** until the peaks sit in the green.
4. Under Transmit, click **Send a test tone**. This keys your transmitter for 5 seconds. Listen on another radio and adjust **Transmit level**.
5. Click **Save to node**.

On HotSpotRadio-USB and SHARI boards, the same page sets the radio's frequency and tone. Follow the three steps shown on screen. Only amateur frequencies are accepted.

## If other nodes can't connect to yours
<!-- index: T-Mobile Home Internet; Cellular internet; IAX registration; 44Net Connect; WireGuard tunnel; Incoming connections -->

On T-Mobile Home Internet, many cellular connections and some other providers, other nodes can't reach yours. Two settings under Settings > General help.

- **AllStarLink registration:** turn on **Register over IAX**. Leave it off if connections already work.
- **44Net Connect:** a free tunnel from ARDC gives your node its own public address. Click **Set up 44Net Connect**, create a WireGuard tunnel on the 44Net Connect portal, paste its config and private key, and click **Turn on**. If the tunnel doesn't work, AllStarVCR undoes it and nothing changes.

## Staying safe
<!-- index: Security; Passwords; VPN; Away from home, reaching the dashboard -->

- The dashboard can key your transmitter, so give it a strong password.
- The dashboard answers on your home network only. To reach it from away, use a VPN or an SSH tunnel.
- Never forward port 8080 on your router.
- The public widget port, 8090, is the only one meant for the internet.
- Backups hold your node's passwords. Treat them like keys.

## Troubleshooting and help
<!-- index: Problems; AMI offline; Dashboard won't open; Discord; Check tool -->

| Problem | Try this |
|---|---|
| The dashboard won't open | Check that the address ends in port 8080. Try the node's IP address in place of its name. A new node needs up to 45 minutes after its first power-on. |
| The page looks odd after an update | Click **Reload** in the bar at the top, or refresh the page. |
| The Dashboard says AMI offline | The dashboard can't reach the node software. Use **Restart Asterisk**, then check the AMI login from setup. |
| Schedules run at the wrong time | Open Updates and click **Fix the clock**. |
| Talk is missing or greyed out | Turn on **Use https**, and log in to the dashboard. |
| The browser warns the site is not private | That is the node's own certificate. Choose Advanced, then Proceed, once on each device. |

AllStarVCR also comes with a check tool that tests the whole install and suggests a fix for each problem it finds. The install page on allstarvcr.com explains how to run it.

Still stuck? Ask on the AllStarVCR Discord server, which is linked from allstarvcr.com, or turn on **Remote help**.
