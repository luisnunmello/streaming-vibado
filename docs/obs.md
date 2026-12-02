# Streaming with OBS

A room owner can stream with **OBS Studio 30 or newer** instead of the browser's built-in screen capture. OBS sends one audio and one video track to the server over **WHIP** (WebRTC-HTTP Ingestion Protocol, RFC 9725). It reuses the same mediasoup SFU and the same single WebRTC port as the browser, so viewers watch exactly as usual.

## Setup

1. Open your room's **Studio** (`/dashboard/rooms/<room>`) and click **Connect OBS**.
2. Click **Generate stream key** and copy it. It is shown only once; you can create a new one at any time (the old key stops working).
3. In OBS, open **Settings → Stream**:
   - **Service**: `WHIP`
   - **Server**: the URL shown in the dialog, e.g. `https://stream.example.com/whip`
   - **Bearer token**: the stream key
4. Click **Start Streaming**. Keep the browser studio closed: a room has one streamer at a time.

To stop, stop the stream in OBS (it sends an HTTP `DELETE`) or click **Stop stream** on the room's dashboard entry. Revoking the key in the *Connect OBS* dialog ends a live OBS stream immediately.

## Codec and quality

The server does **not** transcode: viewers decode exactly what OBS encodes.

- Prefer **VP8** (plays in every browser) or **H.264** with the **Constrained Baseline** profile. OBS's default H.264 profile may be Main/High, and some viewers (e.g. Firefox without a hardware/software H.264 decoder for that profile) will then be refused.
- A WHIP stream is a single quality level (OBS does not send simulcast or SVC), so viewers do not get the *Quality* menu and the server's adaptive-layer pressure cannot lower their quality. Sizing and bitrate are chosen in OBS.
- Accounts without audio permission stream video only: the audio track is ignored and the answer marks it inactive.

## Lower latency

OBS's encoder defaults favor quality over latency (**B-frames**, **look-ahead**, psycho-visual tuning), while the browser's screen capture uses WebRTC's zero-latency encoders. A WHIP stream often has a little more delay than a browser stream; it is normal, and it is tuned in OBS (Settings → Output → Streaming):

- **x264**: Tune `zerolatency`, `B-frames 0`.
- **NVIDIA NVENC**: Preset `P1`/`P2`, Tuning `Low Latency`, `B-frames 0`, `Look-ahead 0`, Psycho Visual Tuning off.
- **AMD AMF**: Quality `Speed`, `B-frames 0`, Pre-Analysis off.
- **SVT-AV1**: Preset `12` (realtime), low-delay pred struct.
- Turn off **Settings → Advanced → Stream Delay** (it adds whole seconds).
- Keyframe interval 1–2 s (helps recovery; it does not add latency).

The server path is identical to the browser studio; the difference is on the OBS side.

## Behind nginx / in production

`/whip` is a normal HTTPS request, so the catch-all `location /` in [deploy/nginx.conf.example](../deploy/nginx.conf.example) already forwards it to the app. The media itself still flows over `RTC_PORT` (UDP with TCP fallback), which must be reachable from the OBS machine. In local development the Angular dev server proxies `/whip` to the API server, so the URL shown in the studio works as-is.

## Limitations

- A room can stream from OBS or from the browser studio, not both. Starting OBS while the studio is only *open* takes the room from it (the idle studio stops and is told); while the studio is actually **streaming**, OBS is refused (HTTP 409) until you stop it.
- One ingest key per room.
- WHIP requires OBS 30 or newer.
