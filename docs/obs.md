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

## Behind nginx / in production

`/whip` is a normal HTTPS request, so the catch-all `location /` in [deploy/nginx.conf.example](../deploy/nginx.conf.example) already forwards it to the app. The media itself still flows over `RTC_PORT` (UDP with TCP fallback), which must be reachable from the OBS machine. In local development the Angular dev server proxies `/whip` to the API server, so the URL shown in the studio works as-is.

## Limitations

- A room can stream from OBS or from the browser studio, not both. Starting OBS while the studio owns the room is refused (HTTP 409); closing the studio first is enough.
- One ingest key per room.
- WHIP requires OBS 30 or newer.
