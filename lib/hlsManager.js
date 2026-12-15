'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HLS_ROOT = path.join(os.tmpdir(), 'file-live-hls');
const SESSION_IDLE_MS = 5 * 60 * 1000;
const SEGMENT_SECONDS = 4;

const QUALITY_PROFILES = {
  '480p': { scale: 'scale=-2:min(480\\,ih),', bitrate: '1400k', maxrate: '1800k', bufsize: '3600k' },
  '720p': { scale: 'scale=-2:min(720\\,ih),', bitrate: '2800k', maxrate: '3500k', bufsize: '7000k' },
  '1080p': { scale: '', bitrate: '5000k', maxrate: '6500k', bufsize: '12000k' },
};

class HlsSessionManager {
  constructor() {
    /** @type {Map<string, object>} */
    this.sessions = new Map();
    this.reaper = setInterval(() => this.reapIdleSessions(), 30000);
    this.reaper.unref();
  }

  async init() {
    await fsp.rm(HLS_ROOT, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(HLS_ROOT, { recursive: true });
  }

  _buildKey(itemId, quality, audioIndex, startSec) {
    return `${itemId}:${quality}:${audioIndex}:${startSec}`;
  }

  _buildFfmpegArgs(item, opts, outDir, encoder) {
    const profile = QUALITY_PROFILES[opts.quality] || QUALITY_PROFILES['720p'];
    const startSec = Math.max(0, Math.floor(opts.startSec || 0));
    const audioIdx = Math.max(0, Math.floor(opts.audioIndex || 0));
    const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];

    const canCopyVideo = Boolean(item.canRemuxVideo && opts.quality === '1080p');
    let vArgs;
    if (canCopyVideo) {
      vArgs = ['-c:v', 'copy'];
    } else if (encoder === 'h264_qsv') {
      vArgs = [
        '-vf', `${profile.scale}format=nv12`,
        '-c:v', 'h264_qsv',
        '-preset', 'veryfast',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', '96',
      ];
    } else if (encoder === 'h264_nvenc') {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', '96',
      ];
    } else if (encoder === 'h264_amf') {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'h264_amf',
        '-quality', 'speed',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', '96',
      ];
    } else {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'libx264',
        '-preset', 'superfast',
        '-crf', '23',
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', '96',
        '-keyint_min', '48',
        '-sc_threshold', '0',
      ];
    }

    const aArgs = item.canRemuxAudio && audioIdx === 0
      ? ['-c:a', 'copy']
      : ['-c:a', 'aac', '-ac', '2', '-b:a', '128k'];

    const segPattern = path.join(outDir, 'seg_%05d.ts');
    const playlistPath = path.join(outDir, 'index.m3u8');

    return [
      '-hide_banner',
      '-loglevel', 'error',
      ...seekArgs,
      '-i', item.path,
      '-map', '0:v:0',
      '-map', `0:a:${audioIdx}?`,
      ...vArgs,
      ...aArgs,
      '-f', 'hls',
      '-hls_time', String(SEGMENT_SECONDS),
      '-hls_list_size', '0',
      '-hls_playlist_type', 'event',
      '-hls_flags', 'temp_file+independent_segments',
      '-hls_segment_filename', segPattern,
      playlistPath,
    ];
  }

  /**
   * Ensures an HLS transcode session exists for (itemId, quality, audioIndex, startSec)
   * and waits until the first segment & playlist are ready on disk.
   */
  async ensureSession(item, opts, encoder) {
    const quality = QUALITY_PROFILES[opts.quality] ? opts.quality : '720p';
    const audioIndex = Math.max(0, Number.parseInt(opts.audioIndex || '0', 10) || 0);
    const startSec = Math.max(0, Number.parseInt(opts.startSec || '0', 10) || 0);
    const key = this._buildKey(item.id, quality, audioIndex, startSec);

    const existing = this.sessions.get(key);
    if (existing) {
      existing.lastAccess = Date.now();
      await existing.readyPromise;
      return existing;
    }

    // Stop older sessions for the same item so CPU/GPU doesn't accumulate on repeated seeks
    for (const [otherKey, sess] of this.sessions.entries()) {
      if (sess.itemId === item.id) {
        await this.destroySession(otherKey);
      }
    }

    const sessionId = crypto.randomBytes(8).toString('hex');
    const dir = path.join(HLS_ROOT, sessionId);
    await fsp.mkdir(dir, { recursive: true });

    const args = this._buildFfmpegArgs(item, { quality, audioIndex, startSec }, dir, encoder);
    const ff = spawn('ffmpeg', args, { windowsHide: true });

    let stderrLog = '';
    ff.stderr.on('data', (d) => {
      if (stderrLog.length < 2048) stderrLog += d.toString('utf8');
    });

    const session = {
      id: sessionId,
      key,
      itemId: item.id,
      itemName: item.name,
      dir,
      playlistPath: path.join(dir, 'index.m3u8'),
      ffmpeg: ff,
      finished: false,
      failed: false,
      lastAccess: Date.now(),
      readyPromise: null,
    };

    ff.on('close', (code) => {
      session.finished = true;
      if (code !== 0 && code !== null && !session.killedByUs) {
        session.failed = true;
        session.error = stderrLog.trim() || `FFmpeg exited with code ${code}`;
      }
    });

    session.readyPromise = new Promise((resolve, reject) => {
      const deadline = Date.now() + 20000;
      const poll = async () => {
        if (session.killedByUs) return reject(new Error('Session stopped'));
        if (session.failed) return reject(new Error(session.error || 'Transcode failed'));
        try {
          const text = await fsp.readFile(session.playlistPath, 'utf8');
          if (text.includes('.ts')) {
            return resolve(session);
          }
        } catch {
          // Wait for first segment
        }
        if (Date.now() > deadline) {
          return reject(new Error('Timed out preparing HLS stream'));
        }
        setTimeout(poll, 120);
      };
      poll();
    });

    this.sessions.set(key, session);
    await session.readyPromise;
    return session;
  }

  getSessionById(sessionId) {
    for (const sess of this.sessions.values()) {
      if (sess.id === sessionId) {
        sess.lastAccess = Date.now();
        return sess;
      }
    }
    return null;
  }

  async readPlaylistForSession(session) {
    session.lastAccess = Date.now();
    const raw = await fsp.readFile(session.playlistPath, 'utf8');
    // Rewrite segment filenames to session-scoped URLs
    return raw.replace(/^(seg_\d+\.ts)$/gm, `/hls/seg/${session.id}/$1`);
  }

  getSegmentStream(sessionId, segName) {
    if (!/^seg_\d+\.ts$/.test(segName)) return null;
    const session = this.getSessionById(sessionId);
    if (!session) return null;
    const fullPath = path.join(session.dir, segName);
    if (!fs.existsSync(fullPath)) return null;
    const stat = fs.statSync(fullPath);
    return {
      size: stat.size,
      stream: fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }),
    };
  }

  async stopItemSessions(itemId) {
    for (const [key, sess] of this.sessions.entries()) {
      if (sess.itemId === itemId) {
        await this.destroySession(key);
      }
    }
  }

  async destroySession(key) {
    const sess = this.sessions.get(key);
    if (!sess) return;
    this.sessions.delete(key);
    sess.killedByUs = true;
    if (sess.ffmpeg && !sess.ffmpeg.killed) {
      sess.ffmpeg.kill('SIGKILL');
    }
    await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
  }

  async reapIdleSessions() {
    const now = Date.now();
    for (const [key, sess] of this.sessions.entries()) {
      if (now - sess.lastAccess > SESSION_IDLE_MS) {
        await this.destroySession(key);
      }
    }
  }

  async shutdown() {
    clearInterval(this.reaper);
    const keys = Array.from(this.sessions.keys());
    for (const k of keys) {
      await this.destroySession(k);
    }
    await fsp.rm(HLS_ROOT, { recursive: true, force: true }).catch(() => {});
  }

  getActiveCount() {
    return Array.from(this.sessions.values()).filter((s) => !s.finished).length;
  }
}

module.exports = { HlsSessionManager, QUALITY_PROFILES };
