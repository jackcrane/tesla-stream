# Custom video player (no `<video>`)

A plain MP4 (HTTP Range) or an HLS stream (fragmented-MP4 segments) → own demuxers → WebCodecs → `<canvas>` + WebAudio. Frontend only, no build step.

## Prepare a video

```bash
ffmpeg -i input.mov -c:v libx264 -profile:v high -pix_fmt yuv420p -g 60 \
  -c:a aac -b:a 160k -movflags +faststart out.mp4
```

H.264 + AAC, non-fragmented MP4. `-g 60` (keyframe every ~2s) makes seeking snappy. `+faststart` puts the index at the front so playback starts after one request.

## S3 CORS

The bucket (or CloudFront) must allow the page's origin to send `Range` and read `Content-Range`:

```json
[{"AllowedOrigins": ["*"], "AllowedMethods": ["GET", "HEAD"], "AllowedHeaders": ["Range"],
  "ExposeHeaders": ["Content-Range", "Content-Length", "Accept-Ranges"]}]
```

## Use

Open `index.html?src=<url>` or paste a URL in the box. Serve the folder over http(s); `node serve.mjs` is a local server with Range support.

Keys: space/k play, ←/→ ±5s, j/l ±10s, ↑/↓ volume, m mute, f fullscreen, i stats, 0–9 jump.

## Jellyfin and transcoding

Picking an item asks the server (PlaybackInfo) how to play it for a client that does MP4 / H.264 / AAC within `LIMITS` in `src/jellyfin.js` (default 1080p, 8-bit, 8 Mbps). If the file fits, it is direct-played. Otherwise the server transcodes to H.264/AAC as HLS with fMP4 segments, and `src/media-hls.js` plays it. A ↻ badge marks items that will be transcoded. When you stop or replace a stream, the player tells Jellyfin to stop its ffmpeg job.

Any HLS URL with fMP4 segments (`#EXT-X-MAP`) can also be pasted into the URL box. MPEG-TS, encrypted and live playlists are not supported.

## Built for weak hardware

- Hardware decoding preferred; only 5 decoded frames are held at a time; the canvas is never larger than the video.
- No polling: decode back-pressure is event driven, the render loop idles at 10 Hz when nothing is playing, and the progress bar repaints 4 times a second.
- HLS keeps at most 4 segments in memory, fetches them strictly in order, aborts requests made stale by a seek, and doesn't seek the server while you drag the scrubber.
- Audio is merged into ~250 ms buffers instead of one node per AAC packet.

## Stats for nerds

The chart icon in the control bar (or `i`) opens a live panel: shown/decoded fps, dropped frames, decode latency, frame lateness, draw/tick time, queue depths, audio lead, network (segments, Mbps, fetch times), stalls, long tasks, heap, and recent errors. **Copy report** puts a JSON report on the clipboard, with a per-second history of the last minute, and with the URL's query string removed so API keys aren't included. Counters are always on but tiny; the panel itself renders once a second and only while open.

Limits: Chromium-class browsers (WebCodecs), no rotation metadata, no subtitles, plain-file playback needs non-fragmented MP4.
