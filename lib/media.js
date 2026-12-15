'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const VIDEO_EXTS = new Map([
  ['.mp4', { mime: 'video/mp4', browserNative: true }],
  ['.m4v', { mime: 'video/mp4', browserNative: true }],
  ['.webm', { mime: 'video/webm', browserNative: true }],
  ['.mov', { mime: 'video/quicktime', browserNative: true }],
  ['.ogv', { mime: 'video/ogg', browserNative: true }],
  ['.mkv', { mime: 'video/x-matroska', browserNative: false }],
  ['.avi', { mime: 'video/x-msvideo', browserNative: false }],
  ['.wmv', { mime: 'video/x-ms-wmv', browserNative: false }],
  ['.flv', { mime: 'video/x-flv', browserNative: false }],
  ['.ts', { mime: 'video/mp2t', browserNative: false }],
]);

const AUDIO_EXTS = new Map([
  ['.mp3', { mime: 'audio/mpeg', browserNative: true }],
  ['.m4a', { mime: 'audio/mp4', browserNative: true }],
  ['.aac', { mime: 'audio/aac', browserNative: true }],
  ['.wav', { mime: 'audio/wav', browserNative: true }],
  ['.ogg', { mime: 'audio/ogg', browserNative: true }],
  ['.opus', { mime: 'audio/opus', browserNative: true }],
  ['.flac', { mime: 'audio/flac', browserNative: true }],
  ['.weba', { mime: 'audio/webm', browserNative: true }],
  ['.wma', { mime: 'audio/x-ms-wma', browserNative: false }],
]);

const SUBTITLE_EXTS = new Set(['.vtt', '.srt']);

let cachedHasFfmpeg = null;
let cachedBestEncoder = null;

function checkFfmpegAvailable() {
  if (cachedHasFfmpeg !== null) return Promise.resolve(cachedHasFfmpeg);
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { timeout: 3000 }, (err) => {
      cachedHasFfmpeg = !err;
      resolve(cachedHasFfmpeg);
    });
  });
}

/**
 * Benchmarks hardware H.264 encoders once at startup so transcoding uses GPU (QSV/NVENC/AMF)
 * when available instead of pegging the laptop CPU.
 */
async function detectBestVideoEncoder() {
  if (cachedBestEncoder) return cachedBestEncoder;
  const has = await checkFfmpegAvailable();
  if (!has) {
    cachedBestEncoder = 'libx264';
    return cachedBestEncoder;
  }

  for (const enc of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
    const ok = await new Promise((resolve) => {
      execFile(
        'ffmpeg',
        ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=0.2', '-pix_fmt', 'yuv420p', '-c:v', enc, '-f', 'null', '-'],
        { timeout: 4000 },
        (err) => resolve(!err)
      );
    });
    if (ok) {
      cachedBestEncoder = enc;
      return cachedBestEncoder;
    }
  }
  cachedBestEncoder = 'libx264';
  return cachedBestEncoder;
}

/**
 * Probes media codecs, resolution, and duration using ffprobe so the backend
 * can prepare optimal direct-play or remux/transcode streaming.
 */
function probeMedia(filePath, mediaInfo) {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 6000 },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve({
            duration: null,
            resolution: null,
            videoCodec: null,
            audioCodec: null,
            needsTranscode: !mediaInfo.browserNative,
            canRemuxVideo: false,
            canRemuxAudio: false,
          });
        }
        try {
          const parsed = JSON.parse(stdout);
          const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
          const vStream = streams.find((s) => s.codec_type === 'video');
          const aStream = streams.find((s) => s.codec_type === 'audio');
          const rawDur = Number.parseFloat(parsed.format?.duration || vStream?.duration || '0');
          const durationFloat = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : null;
          const duration = durationFloat ? Math.round(durationFloat) : null;

          let fps = 24;
          const rateStr = vStream?.avg_frame_rate || vStream?.r_frame_rate || '24/1';
          const rateParts = String(rateStr).split('/');
          if (rateParts.length === 2) {
            const num = Number(rateParts[0]);
            const den = Number(rateParts[1]);
            if (den > 0 && num > 0) {
              const calc = num / den;
              if (calc >= 10 && calc <= 120) fps = calc;
            }
          }

          const videoCodec = vStream?.codec_name?.toLowerCase() || null;
          const audioCodec = aStream?.codec_name?.toLowerCase() || null;
          const height = vStream?.height ? `${vStream.height}p` : null;

          const audioStreams = streams.filter((s) => s.codec_type === 'audio');
          const audioTracks = audioStreams.map((s, idx) => {
            const lang = s.tags?.language ? s.tags.language.toUpperCase() : '';
            const title = s.tags?.title || '';
            const ch = s.channels ? `${s.channels}ch` : '';
            const label = [title || lang || `Audio ${idx + 1}`, ch].filter(Boolean).join(' · ');
            return {
              index: idx,
              label,
              codec: s.codec_name?.toLowerCase() || null,
            };
          });

          const browserSafeVideo = !videoCodec || ['h264', 'vp8', 'vp9', 'av1'].includes(videoCodec);
          const browserSafeAudio = !audioCodec || ['aac', 'mp3', 'opus', 'vorbis', 'flac', 'pcm_s16le'].includes(audioCodec);
          const needsTranscode = !mediaInfo.browserNative || !browserSafeVideo || !browserSafeAudio;

          resolve({
            duration,
            durationFloat,
            fps,
            resolution: height,
            videoCodec,
            audioCodec,
            audioTracks,
            needsTranscode,
            canRemuxVideo: videoCodec === 'h264',
            canRemuxAudio: ['aac', 'mp3'].includes(audioCodec || ''),
          });
        } catch {
          resolve({
            duration: null,
            resolution: null,
            videoCodec: null,
            audioCodec: null,
            audioTracks: [],
            needsTranscode: !mediaInfo.browserNative,
            canRemuxVideo: false,
            canRemuxAudio: false,
          });
        }
      }
    );
  });
}

function classifyMedia(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (VIDEO_EXTS.has(ext)) {
    const info = VIDEO_EXTS.get(ext);
    return { kind: 'video', ext, mime: info.mime, browserNative: info.browserNative };
  }
  if (AUDIO_EXTS.has(ext)) {
    const info = AUDIO_EXTS.get(ext);
    return { kind: 'audio', ext, mime: info.mime, browserNative: info.browserNative };
  }
  return null;
}

/**
 * Finds adjacent .vtt or .srt subtitle tracks matching the media file's base name.
 */
async function findSubtitlesForFile(mediaPath) {
  const dir = path.dirname(mediaPath);
  const base = path.basename(mediaPath, path.extname(mediaPath));
  const tracks = [];
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SUBTITLE_EXTS.has(ext)) continue;
      const stem = path.basename(entry.name, ext);
      if (stem === base || stem.startsWith(`${base}.`)) {
        const suffix = stem.slice(base.length).replace(/^\./, '');
        tracks.push({
          fileName: entry.name,
          fullPath: path.join(dir, entry.name),
          label: suffix || 'Subtitles',
          ext,
        });
      }
    }
  } catch {
    // Directory unreadable; ignore subtitles
  }
  return tracks;
}

/**
 * Converts SRT text to WebVTT format on the fly for browser <track> playback.
 */
function srtToVtt(srtText) {
  const cleaned = String(srtText).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = cleaned.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2 --> $3.$4'
  );
  return `WEBVTT\n\n${converted}`;
}

/**
 * Lists quick-access user folders & active Windows drives for the built-in laptop explorer.
 */
async function getExploreRoots() {
  const home = os.homedir();
  const quickCandidates = [
    { name: 'Desktop', path: path.join(home, 'Desktop') },
    { name: 'Downloads', path: path.join(home, 'Downloads') },
    { name: 'Videos', path: path.join(home, 'Videos') },
    { name: 'Music', path: path.join(home, 'Music') },
    { name: 'Home', path },
  ];
  quickCandidates[4].path = home;

  const quick = [];
  for (const item of quickCandidates) {
    try {
      const st = await fsp.stat(item.path);
      if (st.isDirectory()) quick.push(item);
    } catch {
      // skip missing
    }
  }

  const drives = [];
  if (process.platform === 'win32') {
    for (let code = 67; code <= 90; code++) {
      const drivePath = `${String.fromCharCode(code)}:\\`;
      try {
        await fsp.access(drivePath);
        drives.push({ name: drivePath, path: drivePath });
      } catch {
        // drive absent
      }
    }
  } else {
    drives.push({ name: '/', path: '/' });
  }

  return { quick, drives };
}

/**
 * Lists subdirectories and supported video/audio files inside a directory.
 */
async function browseDirectory(dirPath) {
  const resolved = path.resolve(dirPath || os.homedir());
  const stat = await fsp.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error('Selected path is not a directory');
  }

  const entries = await fsp.readdir(resolved, { withFileTypes: true });
  const folders = [];
  const files = [];

  for (const entry of entries) {
    if (entry.name.startsWith('$') || entry.name === 'System Volume Information') continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      folders.push({ name: entry.name, path: fullPath });
    } else if (entry.isFile()) {
      const media = classifyMedia(fullPath);
      if (!media) continue;
      try {
        const st = await fsp.stat(fullPath);
        files.push({
          name: entry.name,
          path: fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          kind: media.kind,
          ext: media.ext,
          mime: media.mime,
          browserNative: media.browserNative,
        });
      } catch {
        // skip unreadable file
      }
    }
  }

  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parent = path.dirname(resolved);
  return {
    currentPath: resolved,
    parentPath: parent !== resolved ? parent : null,
    folders,
    files,
  };
}

/**
 * Opens a native Windows File Picker dialog using PowerShell STA.
 * Returns selected file paths array (empty array if cancelled).
 */
function openNativeWindowsFilePicker() {
  if (process.platform !== 'win32') {
    return Promise.resolve([]);
  }
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
    '$dlg.Title = "Select video or audio files to stream live"',
    '$dlg.Multiselect = $true',
    '$dlg.Filter = "Media Files (*.mp4;*.mkv;*.webm;*.mov;*.avi;*.mp3;*.m4a;*.wav;*.flac;*.ogg)|*.mp4;*.m4v;*.mkv;*.webm;*.mov;*.avi;*.wmv;*.flv;*.ts;*.mp3;*.m4a;*.aac;*.wav;*.ogg;*.opus;*.flac|Video Files|*.mp4;*.m4v;*.mkv;*.webm;*.mov;*.avi;*.wmv;*.flv;*.ts|Audio Files|*.mp3;*.m4a;*.aac;*.wav;*.ogg;*.opus;*.flac|All Files (*.*)|*.*"',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileNames | ConvertTo-Json -Compress }',
  ].join('; ');

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', () => {
      const trimmed = stdout.trim();
      if (!trimmed) return resolve([]);
      try {
        const parsed = JSON.parse(trimmed);
        resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch (err) {
        if (stderr.trim()) return reject(new Error(stderr.trim()));
        resolve([]);
      }
    });
  });
}

/**
 * Opens a native Windows Folder Picker dialog using PowerShell STA.
 */
function openNativeWindowsFolderPicker() {
  if (process.platform !== 'win32') {
    return Promise.resolve(null);
  }
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "Select a folder containing movies or audio"',
    '$dlg.UseDescriptionForTitle = $true',
    'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.SelectedPath }',
  ].join('; ');

  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true }
    );
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', () => {
      const trimmed = stdout.trim();
      resolve(trimmed || null);
    });
  });
}

/**
 * Streams media as smooth 1-second fragmented MP4 using hardware acceleration (QSV/NVENC/AMF)
 * when available, with quality scaling, audio track selection, and instant -ss seeking.
 */
function streamWithFfmpeg(filePath, kind, meta, opts, req, res) {
  const startSec = Math.max(0, Number.parseFloat(opts?.startSec || '0') || 0);
  const audioIdx = Math.max(0, Number.parseInt(opts?.audioIndex || '0', 10) || 0);
  const quality = opts?.quality === '1080p' ? '1080p' : '720p';
  const encoder = cachedBestEncoder || 'libx264';

  const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];
  let args;

  if (kind === 'audio') {
    args = [
      '-hide_banner',
      '-loglevel',
      'error',
      ...seekArgs,
      '-i',
      filePath,
      '-vn',
      '-map',
      `0:a:${audioIdx}?`,
      '-c:a',
      'aac',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-f',
      'adts',
      'pipe:1',
    ];
  } else {
    const canCopyVideo = Boolean(meta?.canRemuxVideo && quality === '1080p');
    let vArgs;
    if (canCopyVideo) {
      vArgs = ['-c:v', 'copy'];
    } else {
      const scaleFilter = quality === '720p' ? 'scale=-2:min(720\\,ih),' : '';
      const bitrate = quality === '720p' ? '2800k' : '5000k';
      const maxrate = quality === '720p' ? '3500k' : '6500k';
      const bufsize = quality === '720p' ? '7000k' : '12000k';

      if (encoder === 'h264_qsv') {
        vArgs = ['-vf', `${scaleFilter}format=nv12`, '-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', bitrate, '-maxrate', maxrate, '-bufsize', bufsize, '-g', '48'];
      } else if (encoder === 'h264_nvenc') {
        vArgs = ['-vf', `${scaleFilter}format=yuv420p`, '-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', bitrate, '-maxrate', maxrate, '-bufsize', bufsize, '-g', '48'];
      } else if (encoder === 'h264_amf') {
        vArgs = ['-vf', `${scaleFilter}format=yuv420p`, '-c:v', 'h264_amf', '-quality', 'speed', '-b:v', bitrate, '-maxrate', maxrate, '-bufsize', bufsize, '-g', '48'];
      } else {
        vArgs = ['-vf', `${scaleFilter}format=yuv420p`, '-c:v', 'libx264', '-preset', 'superfast', '-crf', '23', '-maxrate', maxrate, '-bufsize', bufsize, '-g', '48', '-keyint_min', '48', '-sc_threshold', '0'];
      }
    }

    const aArgs = meta?.canRemuxAudio && audioIdx === 0 ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '128k'];
    args = [
      '-hide_banner',
      '-loglevel',
      'error',
      ...seekArgs,
      '-i',
      filePath,
      '-map',
      '0:v:0',
      '-map',
      `0:a:${audioIdx}?`,
      ...vArgs,
      ...aArgs,
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-frag_duration',
      '1000000',
      '-f',
      'mp4',
      'pipe:1',
    ];
  }

  const mime = kind === 'audio' ? 'audio/aac' : 'video/mp4';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  const ff = spawn('ffmpeg', args, { windowsHide: true });
  ff.stdout.pipe(res);

  const cleanup = () => {
    if (!ff.killed) {
      ff.kill('SIGKILL');
    }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  ff.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  });
}

/**
 * Streams a local file with proper HTTP 206 Partial Content Range support for instant seeking.
 */
async function streamFileWithRanges(filePath, mime, req, res) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'File no longer exists on disk' }));
    return;
  }

  const fileSize = stat.size;
  const range = req.headers.range;
  const commonHeaders = {
    'Accept-Ranges': 'bytes',
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }

    let start = match[1] === '' ? 0 : Number.parseInt(match[1], 10);
    let end = match[2] === '' ? fileSize - 1 : Number.parseInt(match[2], 10);

    if (match[1] === '' && match[2] !== '') {
      // Suffix byte range: bytes=-N
      const suffix = Number.parseInt(match[2], 10);
      start = Math.max(0, fileSize - suffix);
      end = fileSize - 1;
    }

    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || end >= fileSize || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }

    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...commonHeaders,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkSize,
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 512 * 1024 });
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...commonHeaders,
    'Content-Length': fileSize,
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { highWaterMark: 512 * 1024 });
  stream.on('error', () => {
    if (!res.destroyed) res.destroy();
  });
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

module.exports = {
  checkFfmpegAvailable,
  detectBestVideoEncoder,
  classifyMedia,
  probeMedia,
  findSubtitlesForFile,
  srtToVtt,
  getExploreRoots,
  browseDirectory,
  openNativeWindowsFilePicker,
  openNativeWindowsFolderPicker,
  streamWithFfmpeg,
  streamFileWithRanges,
};
