'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HLS_ROOT = path.join(os.tmpdir(), 'file-live-hls');
const SESSION_IDLE_MS = 8 * 60 * 1000;
const SEGMENT_SECONDS = 4;

const QUALITY_PROFILES = {
  '480p': { scale: 'scale=-2:min(480\\,ih),', bitrate: '1400k', maxrate: '1800k', bufsize: '3600k' },
  '720p': { scale: 'scale=-2:min(720\\,ih),', bitrate: '2800k', maxrate: '3500k', bufsize: '7000k' },
  '1080p': { scale: '', bitrate: '5000k', maxrate: '6500k', bufsize: '12000k' },
};

class HlsSessionManager {
  constructor() {
    /** @type {Map<string, object>} key: `${itemId}:${quality}:${audioIndex}` */
    this.sessions = new Map();
    this.reaper = setInterval(() => this.reapIdleSessions(), 30000);
    this.reaper.unref();
  }

  async init() {
    await fsp.rm(HLS_ROOT, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(HLS_ROOT, { recursive: true });
  }

  _buildKey(itemId, quality, audioIndex) {
    return `${itemId}:${quality}:${audioIndex}`;
  }

  _segName(segIndex) {
    return `seg_${String(segIndex).padStart(5, '0')}.ts`;
  }

  /**
   * Generates a complete VOD .m3u8 manifest for the full movie duration so
   * phone players show the full timeline and can scrub/skip anywhere immediately.
   */
  buildVodManifest(item, quality, audioIndex) {
    const totalDur = item.durationFloat || item.duration;
    if (!totalDur || totalDur <= 0) return null;

    const segCount = Math.max(1, Math.ceil(totalDur / SEGMENT_SECONDS));
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS + 1}`,
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-INDEPENDENT-SEGMENTS',
    ];

    for (let i = 0; i < segCount; i++) {
      const remaining = totalDur - i * SEGMENT_SECONDS;
      const segDur = i === segCount - 1 ? Math.max(0.2, Math.min(SEGMENT_SECONDS, remaining)) : SEGMENT_SECONDS;
      lines.push(`#EXTINF:${segDur.toFixed(6)},`);
      lines.push(`/hls/v/${item.id}/${quality}/${audioIndex}/${this._segName(i)}`);
    }

    lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
  }

  _buildFfmpegArgs(item, quality, audioIndex, startSegIndex, outDir, encoder) {
    const profile = QUALITY_PROFILES[quality] || QUALITY_PROFILES['720p'];
    const startSec = startSegIndex * SEGMENT_SECONDS;
    const seekArgs = startSec > 0 ? ['-ss', String(startSec)] : [];
    const gop = Math.max(24, Math.min(480, Math.round((item.fps || 24) * SEGMENT_SECONDS)));

    let vArgs;
    if (encoder === 'h264_qsv') {
      vArgs = [
        '-vf', `${profile.scale}format=nv12`,
        '-c:v', 'h264_qsv',
        '-preset', 'veryfast',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', String(gop),
        '-forced_idr', '1',
      ];
    } else if (encoder === 'h264_nvenc') {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'h264_nvenc',
        '-preset', 'p4',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', String(gop),
        '-forced-idr', '1',
      ];
    } else if (encoder === 'h264_amf') {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'h264_amf',
        '-quality', 'speed',
        '-b:v', profile.bitrate,
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', String(gop),
      ];
    } else {
      vArgs = [
        '-vf', `${profile.scale}format=yuv420p`,
        '-c:v', 'libx264',
        '-preset', 'superfast',
        '-crf', '23',
        '-maxrate', profile.maxrate,
        '-bufsize', profile.bufsize,
        '-g', String(gop),
        '-keyint_min', String(gop),
        '-sc_threshold', '0',
      ];
    }

    const aArgs = item.canRemuxAudio && audioIndex === 0
      ? ['-c:a', 'copy']
      : ['-c:a', 'aac', '-ac', '2', '-b:a', '128k'];

    return [
      '-hide_banner',
      '-loglevel', 'error',
      ...seekArgs,
      '-i', item.path,
      '-map', '0:v:0',
      '-map', `0:a:${audioIndex}?`,
      ...vArgs,
      '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
      ...aArgs,
      '-muxdelay', '0',
      '-muxpreload', '0',
      '-output_ts_offset', String(startSec),
      '-f', 'hls',
      '-hls_time', String(SEGMENT_SECONDS),
      '-hls_list_size', '0',
      '-start_number', String(startSegIndex),
      '-hls_flags', 'temp_file+independent_segments',
      '-hls_segment_filename', path.join(outDir, 'seg_%05d.ts'),
      path.join(outDir, 'worker.m3u8'),
    ];
  }

  async _getOrCreateSession(item, quality, audioIndex) {
    const key = this._buildKey(item.id, quality, audioIndex);
    let session = this.sessions.get(key);
    if (session) {
      session.lastAccess = Date.now();
      return session;
    }

    // Keep at most 1 active transcode worker per movie item so switching quality/audio frees old worker
    for (const [otherKey, other] of this.sessions.entries()) {
      if (other.itemId === item.id) {
        await this._stopWorker(other);
        this.sessions.delete(otherKey);
        await fsp.rm(other.dir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const dir = path.join(HLS_ROOT, `${item.id}_${quality}_${audioIndex}`);
    await fsp.mkdir(dir, { recursive: true });
    session = {
      key,
      itemId: item.id,
      dir,
      worker: null,
      workerStartSeg: -1,
      highestReadySeg: -1,
      workerFinished: false,
      workerFailed: false,
      workerError: null,
      lastAccess: Date.now(),
      spawnChain: Promise.resolve(),
    };
    this.sessions.set(key, session);
    return session;
  }

  async _stopWorker(session) {
    if (session.worker && !session.worker.killed) {
      session.workerKilledByUs = true;
      session.worker.kill('SIGKILL');
      session.worker = null;
    }
  }

  async _spawnWorkerAt(session, item, quality, audioIndex, startSegIndex, encoder) {
    await this._stopWorker(session);

    session.workerStartSeg = startSegIndex;
    session.highestReadySeg = startSegIndex - 1;
    session.workerFinished = false;
    session.workerFailed = false;
    session.workerError = null;
    session.workerKilledByUs = false;

    const args = this._buildFfmpegArgs(item, quality, audioIndex, startSegIndex, session.dir, encoder);
    const ff = spawn('ffmpeg', args, { windowsHide: true });
    session.worker = ff;

    let stderrLog = '';
    ff.stderr.on('data', (d) => {
      if (stderrLog.length < 2048) stderrLog += d.toString('utf8');
    });

    ff.on('close', (code) => {
      if (session.worker === ff) {
        session.worker = null;
        session.workerFinished = true;
        if (code !== 0 && code !== null && !session.workerKilledByUs) {
          session.workerFailed = true;
          session.workerError = stderrLog.trim() || `FFmpeg exited with code ${code}`;
        }
      }
    });
  }

  async _findHighestContinuousSeg(session, fromSeg) {
    let idx = Math.max(fromSeg, session.highestReadySeg);
    while (idx + 1 >= 0) {
      const nextFile = path.join(session.dir, this._segName(idx + 1));
      if (fs.existsSync(nextFile)) {
        idx += 1;
      } else {
        break;
      }
    }
    session.highestReadySeg = idx;
    return idx;
  }

  /**
   * Pre-warms transcode at a starting segment (e.g. seg 0 or resume point) when playlist is loaded.
   */
  async warmStart(item, quality, audioIndex, startSegIndex, encoder) {
    const q = QUALITY_PROFILES[quality] ? quality : '720p';
    const aIdx = Math.max(0, Number.parseInt(audioIndex || '0', 10) || 0);
    const segIdx = Math.max(0, Number.parseInt(startSegIndex || '0', 10) || 0);
    const session = await this._getOrCreateSession(item, q, aIdx);

    const targetPath = path.join(session.dir, this._segName(segIdx));
    if (fs.existsSync(targetPath)) return;

    session.spawnChain = session.spawnChain.then(async () => {
      if (fs.existsSync(targetPath)) return;
      if (!session.worker || segIdx < session.workerStartSeg || segIdx > session.workerStartSeg + 4) {
        await this._spawnWorkerAt(session, item, q, aIdx, segIdx, encoder);
      }
    });
    await session.spawnChain;
  }

  /**
   * Returns a readable stream for any requested VOD segment `segIndex`.
   * Serves instantly from cache if already generated, waits if current worker is almost there,
   * or jumps the ffmpeg worker directly to `segIndex * 4s` when user scrubs far ahead/back.
   */
  async getVodSegment(item, quality, audioIndex, segIndex, encoder) {
    const q = QUALITY_PROFILES[quality] ? quality : '720p';
    const aIdx = Math.max(0, Number.parseInt(audioIndex || '0', 10) || 0);
    const segIdx = Math.max(0, segIndex);
    const session = await this._getOrCreateSession(item, q, aIdx);
    const segPath = path.join(session.dir, this._segName(segIdx));

    // 1. Instant cache hit
    if (fs.existsSync(segPath)) {
      const st = fs.statSync(segPath);
      return { size: st.size, stream: fs.createReadStream(segPath, { highWaterMark: 256 * 1024 }) };
    }

    // 2. Serialize worker decisions so parallel segment requests don't respawn redundantly
    await (session.spawnChain = session.spawnChain.then(async () => {
      if (fs.existsSync(segPath)) return;

      const highest = await this._findHighestContinuousSeg(session, session.workerStartSeg);
      const workerAlive = Boolean(session.worker && !session.workerFinished && !session.workerFailed);
      const withinRollingHorizon =
        workerAlive &&
        segIdx >= session.workerStartSeg &&
        segIdx <= Math.max(highest, session.workerStartSeg) + 5;

      if (!withinRollingHorizon) {
        await this._spawnWorkerAt(session, item, q, aIdx, segIdx, encoder);
      }
    }));

    // 3. Wait until segPath is atomically renamed into place by ffmpeg temp_file
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (fs.existsSync(segPath)) {
        const st = fs.statSync(segPath);
        if (st.size > 0) {
          return { size: st.size, stream: fs.createReadStream(segPath, { highWaterMark: 256 * 1024 }) };
        }
      }
      if (session.workerFailed) {
        throw new Error(session.workerError || 'Transcode worker failed');
      }
      // If ffmpeg finished naturally right before final segment check
      if (session.workerFinished && fs.existsSync(segPath)) {
        const st = fs.statSync(segPath);
        return { size: st.size, stream: fs.createReadStream(segPath, { highWaterMark: 256 * 1024 }) };
      }
      if (session.workerFinished && !fs.existsSync(segPath)) {
        throw new Error('Requested segment past end of media');
      }
      await new Promise((r) => setTimeout(r, 90));
    }

    throw new Error('Timed out generating HLS segment');
  }

  async stopItemSessions(itemId) {
    for (const [key, sess] of this.sessions.entries()) {
      if (sess.itemId === itemId) {
        await this._stopWorker(sess);
        this.sessions.delete(key);
        await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async reapIdleSessions() {
    const now = Date.now();
    for (const [key, sess] of this.sessions.entries()) {
      if (now - sess.lastAccess > SESSION_IDLE_MS) {
        await this._stopWorker(sess);
        this.sessions.delete(key);
        await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async shutdown() {
    clearInterval(this.reaper);
    for (const [key, sess] of this.sessions.entries()) {
      await this._stopWorker(sess);
      this.sessions.delete(key);
      await fsp.rm(sess.dir, { recursive: true, force: true }).catch(() => {});
    }
    await fsp.rm(HLS_ROOT, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { HlsSessionManager, QUALITY_PROFILES, SEGMENT_SECONDS };
