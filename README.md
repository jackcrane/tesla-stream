# Custom video player (no `<video>`)

MP4 over HTTP Range → own demuxer (`src/mp4.js`) → WebCodecs → `<canvas>` + WebAudio. Frontend only, no build step.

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

Keys: space/k play, ←/→ ±5s, j/l ±10s, ↑/↓ volume, m mute, f fullscreen, 0–9 jump.

Limits: Chromium-class browsers (WebCodecs), no rotation metadata, no subtitles, no fragmented MP4.
