# VideoShare (File Live)

Stream local video and audio files from your Windows laptop directly to your phone's browser over Wi-Fi — **no file transfer and no third-party phone app required**.

## Features

- **Fastify + Adaptive HLS Streaming Engine:** Transcodes non-browser formats (`.mkv`, `.avi`, 10-bit HEVC, 5.1/7.1 EAC3/DTS) into smooth 4-second HLS segments using hardware acceleration (`h264_qsv` / `h264_nvenc` / `h264_amf`, with `libx264` fallback).
- **Zero-Copy Range Streaming:** Native `.mp4`, `.webm`, `.mp3`, `.m4a`, `.wav`, `.flac`, and `.ogg` files stream via HTTP `206 Partial Content` byte ranges with `512 KB` read buffers.
- **Offline Phone Web Player (`hls.js`):** Served completely locally with zero external CDNs — supports quality switching (`480p Saver`, `720p Smooth`, `1080p HD`), multi-audio track switching, `.srt`/`.vtt` subtitles, timeline seeking, playback speed (`1x`–`2x`), and per-file resume position.
- **Host Studio UI:** Pick single or multiple files via native Windows file/folder dialogs or the built-in folder browser, toggle live access, share per-file direct QR codes & links (`/?play=<id>`), and optionally lock access with a rate-limited 4-digit PIN.

## Requirements

- [Node.js](https://nodejs.org/) v20+
- [FFmpeg](https://ffmpeg.org/) (`ffmpeg` and `ffprobe` on `PATH` for HLS transcoding, codec probing, and multi-audio support)

## Quick Start

1. Install dependencies:
   ```bash
   npm install
   ```
2. Start the server (or double-click `start.bat` on Windows):
   ```bash
   npm start
   ```
3. In the Host Studio (`http://localhost:8765/host`), select one or more video/audio files.
4. Ensure your phone and laptop are on the same Wi-Fi (or phone Hotspot), then scan the QR code or open the displayed URL in Chrome/Safari on your phone.
