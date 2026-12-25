# Streaming

Screen sharing in the browser through an **SFU** (not peer-to-peer): a streamer publishes one stream to the server, and the server forwards it to every viewer.

- **Backend:** Express + [mediasoup](https://mediasoup.org) (SFU) + socket.io signaling + SQLite, TypeScript
- **Frontend:** Angular
- **Accounts:** the admin (master password) invites **users** with activation keys. Users create public or private rooms, stream in them, and can invite others with referral keys. Viewers need no account.

```
streamer browser ──WebRTC──▶ mediasoup (server) ──WebRTC──▶ viewer browsers
        └──── HTTPS / socket.io signaling via Express (behind nginx) ────┘
```

## Pages

| Address | Who | What |
|---|---|---|
| `/`, `/dashboard/rooms` | everyone | The rooms page: visitors see the public rooms (live ones first); signed-in users also manage their own rooms. `/lobbies` redirects here |
| `/r/<room>` | everyone | Watch a room. Friends-only rooms need to be a friend of the owner; private rooms need their secret link (`/r/<room>?key=…`) |
| `/r/main` | everyone | The admin's permanent room |
| `/login`, `/register`, `/activate` | everyone | Sign in; create an account without a code; activate an account with a key |
| `/dashboard/rooms` | admin, users | Create, rename, change access (friends/private/public), copy link, new secret link, stop, delete |
| `/dashboard/rooms/<room>` | room owner | **Studio**: stream into the room |
| `/dashboard/friends` | users | Send and answer friend requests, remove friends, and watch a friend's live room |
| `/dashboard/referrals` | users with referrals | Create and revoke referral keys |
| `/dashboard/account` | admin, users | Change password, redeem a streaming access code, see your limits and usage |
| `/dashboard/users` | admin | Create users, give them a limit preset (or custom limits), allow/disable streaming, edit referrals, reset passwords, disable, delete |
| `/dashboard/presets` | admin | Limit presets: create, edit (users on the preset update at once), choose the default, delete |
| `/dashboard/bandwidth` | admin | Live traffic, active rooms, protection settings, pause switch |
| `/changelog` | everyone | The full changelog (also linked in the header) |

## Run locally (development)

Requires Node 22.13 or newer. Two terminals:

```bash
npm run install:all        # once
npm run dev:server         # http://localhost:3000  (prints the generated admin password on first run)
npm run dev:client         # http://localhost:4200  (proxies /api and /socket.io to :3000)
```

Open `http://localhost:4200/login` and sign in as **`admin`** with the printed password.
Screen capture only works on `localhost` or HTTPS, so use `localhost` (not a LAN address) for the streaming page.

Testing from another device on your LAN: the server announces your LAN IP to browsers automatically. If it picks the wrong network adapter, set `MEDIASOUP_ANNOUNCED_IP`. Viewing works over plain HTTP; streaming from a non-localhost address needs HTTPS.

Tests: `npm --prefix server test` starts the real server against a temporary database and checks accounts, keys, referrals, limits, rooms, friends, open registration and the per-IP cap.

## Accounts, keys and referrals

1. **Admin** signs in as `admin` with the master password (change it under *Account*).
2. **Anyone can create an account** from **Create account** on the sign-in page, without a code. That account can sign in, watch streams and make friends, but **cannot create rooms or stream** until it redeems an access code. Streamers need a redeemed code.
3. **Admin → Users → New user:** enter a name, how many referrals the user may create, and (optionally) their limits. The server generates a random key such as `K7QM-2XWD-9PFA-R4TN`, shown **once**. Send it, or the activation link, to the person. Keys expire after 7 days and can be reissued.
4. **With a key**, the person either opens the link (or `/activate`), enters the key and **chooses their own password**, or, if they already created an account, enters the key under *Account → Streaming access*. Either way the account can stream. They then sign in with their name and password.
5. **Referrals:** a user with a referral quota creates keys under *Referrals*. Each key lets one person create an account or lets an existing account unlock streaming. Revoking an unused key frees the slot; keys expire after 14 days.
6. **Invited users** cannot invite anyone, and their limits can never exceed those of the user who invited them. Disabling a user can optionally disable everyone they invited.
7. **Forgot a password?** Users: *Users → Edit → Reset password* gives a new activation key. Admin: see below.
8. **Admin control:** *Users → Edit* has **Allow streaming** / **Disable streaming** to grant or take away streaming access without a key; disabling it also ends the user's running stream.

Keys are stored hashed, so they cannot be shown again after creation. Activation attempts are rate-limited, and so are code redemptions and new account registrations.

## Rooms

- A room has a stable address and exists until its owner deletes it; it is "live" while the owner streams.
- **Public** rooms are listed in `/lobbies`. **Friends** rooms (the default for new rooms) are unlisted and reachable by the owner's friends or through their **random link**. **Private** rooms are unlisted and reachable only through their **random link**. Generating a new link kills the old one and removes current viewers.
- The owner (or the admin) can rename, change access, stop a stream, or delete the room. The admin can manage every room.
- **One room only:** a user whose limit is a single room does not name it: it is "<name>'s room" and follows the user's name if they change it. Only its access is configurable.
- **Share screen:** the button in the header and on the Rooms page goes straight to the studio of your room (the last one you used, or your first one, which is created for you if you have none) and opens the screen picker. If the browser no longer counts the click as a gesture, use the Start button. Accounts without streaming access see *Redeem an access code* instead.
- **Friends:** adding someone sends a **friend request**; the other person must accept it (from the *Friends* page, or right in the viewer list) before you are friends. Friends can watch each other's friends + link rooms: the *Friends* page lists a friend's live room, and *Friends' rooms* on the Rooms page shows friends-only rooms you can watch.
- **Languages:** the interface is available in English and Portuguese (EN / PT switch in the header; the choice is remembered, and the browser language is the default). Translations live in `client/src/app/core/i18n-pt.ts`, keyed by the English text, so a missing entry simply shows in English.

## Limits and bandwidth protection

Each user has limits (rooms, simultaneous streams, bitrate, resolution, frame rate, viewers per room, streams watched at once, stream length, public rooms, audio, monthly traffic), enforced on the server.

**Limit presets.** Limits are organised in named presets (*Presets* page), for example "Small", "Friends", "Trusted". A user *follows* a preset: change the preset and every user on it gets the new limits **immediately**, including in their open studio and on their running stream. New and invited users start on the preset marked *default*. A single user can instead be given **custom limits** (they stop following any preset); choosing a preset for them again links them back. Deleting a preset leaves its users on their current limits as custom values.

**Limits change in real time.** When limits change, the user's open studio updates on its own (controls, maximums and the "Your limits" card), values above the new maximum are pulled down, and a stream in progress is adjusted: the bitrate ceiling is tightened, audio is switched off if it is no longer allowed, the time limit is recalculated and, if fewer simultaneous streams are allowed, the most recently started ones end.

The server also protects your connection as a whole: an upload budget with admission control, a share reserved for the admin, hard bitrate caps, adaptive quality layers, pausing hidden tabs, idle and time limits, per-IP caps, monthly quotas, a pause switch and live monitoring.

**All of it is explained in [docs/bandwidth-protection.md](docs/bandwidth-protection.md).** Set the upload budget to about 70% of your real uplink before opening the server to users.

## Streaming (studio)

- **Video quality** (changeable while live): presets, frame rate, resolution, bitrate, and what to sacrifice when the machine or network can't keep up (*Keep smooth* drops resolution first, best for games; *Keep sharp* drops frame rate first, best for text). Users are limited to their maximums.
- **Camera:** choose **Camera** as the source to stream from a webcam, or open the studio on a phone and choose **Camera** to use the phone's camera. Pick the camera and microphone; on phones the rear camera is used by default.
- **Codec** (set at start): H.264 is usually hardware-encoded (lowest CPU, best for 60 fps) and is sent as Constrained Baseline, the profile every browser accepts. If some viewer's browser cannot decode it (for example a Firefox without OpenH264), use **VP8**, which plays everywhere. VP9/AV1 give better quality per Mbps but use more CPU. Users default to VP8.
- **Adaptive quality** (set at start): sends three quality levels so the server can lower quality for viewers instead of refusing them. On by default for users.
- **Audio:** screen audio (all / shared window only), plus an optional extra input (mic or virtual cable) mixed in, with volume sliders and a mute switch that work live.
- **Change the shared window without stopping:** the *Change screen / window* button opens the picker again and swaps the picture (and screen audio) on the same connection. Viewers keep watching without interruption. In camera mode the same button becomes *Switch camera* and cycles to the next camera.
- **Quick controls on the preview:** a small bar over the preview video has *Screen* (change the shared screen/window), *Mute*, a *Quality* dropdown (the quality presets) and *Stop*, plus a button that puts the preview in full screen with the bar still usable.
- **Controls on your room's page:** when you open your own room's page (`/r/<room>`; the admin gets this on `/r/main`), a *Streamer controls* button shows the same bar over the video.
  - **Studio → "View in this tab":** the stream keeps running while you move around the dashboard and onto the room page, and everything works, including *Screen*. A *LIVE* chip in the dashboard header takes you back to the studio.
  - **Room page opened in another tab:** it controls the studio tab. Mute, quality and Stop work directly. A browser only opens the screen picker for a click in the tab that owns the capture, so *Screen* asks the studio tab, which shows a *Choose new source* button. Close the studio tab and the stream ends, as before.
- **Live stats:** sent bitrate, fps, resolution, encode time, packet loss, RTT, and whether the encoder is limited by CPU or bandwidth.

**Excluding specific apps from the audio:** browsers can't pick individual apps. Use *Shared window only* (Chrome/Edge on Windows), or install a virtual audio cable (e.g. VB-CABLE), route only the wanted apps to it in the Windows volume mixer, and select it as the extra input with screen audio set to *No screen audio*.

**Viewers** get just the video, a click-to-unmute button (browsers block autoplay with sound), volume, fullscreen, a *Quality* menu when the stream offers levels, and a small optional *Stats* readout.

## Streaming from OBS

A room owner can stream with **OBS Studio 30 or newer** instead of the browser's screen capture. OBS sends a single audio and video track over **WHIP** (WebRTC-HTTP Ingestion Protocol) to the same SFU, so viewers watch exactly as usual.

1. Open your room's *Studio* and click **Connect OBS**.
2. Generate a **stream key** (shown once; copy it).
3. In OBS: **Settings → Stream** → Service **WHIP**, **Server** = the URL shown in the dialog (e.g. `https://stream.example.com/whip`), **Bearer token** = the stream key.
4. **Start Streaming**. Keep the browser studio closed: a room has one streamer at a time.

The server answers OBS's WebRTC offer at `POST /whip`, produces its tracks into the room, and ends the session when OBS stops (HTTP `DELETE`) or when you revoke the key. The key is stored hashed and can be reissued at any time (the old one stops working).

Note the trade-offs: a WHIP stream is a **single quality** (no simulcast/SVC), so viewers do not get the *Quality* menu; and, as for the browser, the server does not transcode, so pick **VP8** (plays everywhere) or **H.264 Constrained Baseline** for the widest viewer support. Accounts without audio permission stream video only. See [docs/obs.md](docs/obs.md) for details.

## Version and changelog

The app shows a **changelog** for the running version once per browser session, to people who had opened the site before (a first-ever visit stays quiet). **Close** dismisses it for that session (it shows again the next time the site is opened); **Don't show again** stops it in that browser for good. The modal's **See all changes** button and the **Changelog** link in the header open the full history at `/changelog`.

Release notes live in [client/src/app/core/changelog.ts](client/src/app/core/changelog.ts). Bump the version with `node scripts/bump-version.mjs <patch|minor|major>` and add an entry for it there; the script warns when the entry is missing.

## Deploy with Docker

```bash
git clone <your repo> && cd streaming
cp .env.example .env       # set MEDIASOUP_ANNOUNCED_IP to the server's public IP
docker compose up -d --build
docker compose logs         # shows the generated master password on first start
```

1. **Open the video port** in the firewall / cloud security group: `RTC_PORT` (default **40000**) for **both UDP and TCP**. All WebRTC traffic uses this single port. UDP is the main path; TCP is a slower fallback for viewers whose network blocks UDP. nginx is not involved in the video.
2. **nginx + certbot** for HTTPS: see [deploy/nginx.conf.example](deploy/nginx.conf.example) (includes the WebSocket upgrade headers), then `certbot --nginx -d your.domain`. The container listens on `127.0.0.1:3000` only.
3. Sign in at `https://your.domain/login` as `admin` and **change the master password** under *Account*.
4. On the *Bandwidth* page, set the upload budget to about 70% of your real upload speed.

HTTPS is required for anyone who streams (browsers only allow screen capture on secure origins). Viewers work over plain HTTP too, but use HTTPS anyway.

> On a busy Linux server, Docker's UDP port forwarding adds CPU overhead. [docker-compose.yml](docker-compose.yml) has a commented `network_mode: host` option that avoids it.

### Updating

```bash
./scripts/update.sh              # git pull, rebuild image, restart, wait until healthy
./scripts/update.sh --rollback   # return to the previous image if the update misbehaves
```

An update restarts the container, which **ends all streams** and signs everyone out. Viewers reconnect automatically and streamers start again. Accounts, rooms, limits and traffic totals live in the `streaming-data` volume and survive updates; an existing master password is kept.

### Without Docker

```bash
npm run install:all && npm run build
ADMIN_PASSWORD=... MEDIASOUP_ANNOUNCED_IP=<public ip> TRUST_PROXY=1 npm start
```

Use a process manager (systemd, pm2) to keep it running. Node 22.13+ is required (the database is Node's built-in SQLite).

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port (web + signaling) |
| `RTC_PORT` | `40000` | WebRTC port, UDP + TCP |
| `MEDIASOUP_ANNOUNCED_IP` | LAN IP | Address browsers send video to. **Set to the public IP in production.** |
| `RTC_LISTEN_IP` | `0.0.0.0` | Interface to bind |
| `ADMIN_PASSWORD` | generated | Master password, used only the first time |
| `TRUST_PROXY` | – | Set to `1` behind nginx so rate limiting and the per-IP cap see real client IPs |
| `DATA_DIR` | `server/data` (`/data` in Docker) | Database and settings |
| `EGRESS_BUDGET_MBPS` | `500` | Starting upload budget (later edited on the Bandwidth page) |
| `INGRESS_BUDGET_MBPS` | `800` | Starting download budget |
| `RTC_INITIAL_BITRATE` | `8000000` | Starting bandwidth estimate per viewer (bps), so quality ramps up fast |
| `RTC_MAX_INCOMING_BITRATE` | `60000000` | Cap on what the admin may send (bps) |
| `TLS_KEY`, `TLS_CERT` | – | Optional built-in HTTPS without nginx |
| `NOTIFY_WEBHOOK_URL` | – | Where the admin is notified (new appeals, and reminders while any wait): a Discord webhook URL, or a ntfy.sh topic / any URL that accepts a plain POST |
| `APPEAL_REMINDER_HOURS` | `12` | Hours between reminders while appeals are pending (0 = none) |

Budgets set on the *Bandwidth* page are stored in the database and take precedence over the environment values from then on.

**Forgot the master password?**

- Without Docker: `npm --prefix server run reset-password -- "new password"` (no restart needed).
- With Docker: `docker compose exec streaming rm /data/settings.json && docker compose restart`. On the next start a new password is taken from `ADMIN_PASSWORD` in `.env`, or generated and printed in `docker compose logs`. Users and rooms are not affected.

## Capacity

Server upload ≈ `viewers × bitrate`. At 1080p60 (~10 Mbps) a 500 Mbps budget serves roughly 45 viewers. One mediasoup worker (one CPU core) handles all media forwarding; spreading rooms over several cores is the natural next step when you need hundreds of viewers.

## Status and known limits

This is still a prototype.

- Verified with Chrome automation (fake capture source), directly and in Docker: sign-in, key activation, referrals, private/public rooms, streaming with three quality levels, viewer quality switching, limits, per-IP cap, disabling a user while live, and the bandwidth page. Not yet verified with real high-motion content, many simultaneous viewers, or over the real internet. Check the *Encoder limit* indicator when tuning.
- Sessions are kept in memory: a restart signs everyone out.
- A room has one streamer at a time, and the streamer's room must be open in only one window.
- Screen capture and audio options need a desktop Chromium-based browser (Chrome, Edge). System/window audio capture depends on OS and browser support.
- A 4K display is captured at native size and downscaled by the browser, which costs CPU; if frames drop, check the encode time in the live stats.
