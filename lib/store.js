'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { classifyMedia, findSubtitlesForFile, probeMedia } = require('./media');
const { getLanAddresses } = require('./network');
const { generateQrSvg } = require('./qr');

class LibraryStore {
  constructor(stateFilePath, port) {
    this.stateFile = stateFilePath;
    this.port = port;
    this.hasFfmpeg = false;
    this.videoEncoder = 'libx264';
    this.state = {
      live: true,
      pinEnabled: false,
      pin: String(Math.floor(1000 + Math.random() * 9000)),
      selectedIp: null,
      items: [],
    };
    this.hostSseClients = new Set();
    this.watchSseClients = new Set();
    this.activeStreams = new Map();
    this.pinAttempts = new Map(); // ip -> { count, resetAt }
  }

  makeId(filePath) {
    return crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 12);
  }

  async buildMediaItem(resolved, st, media, overrides = {}) {
    const [subs, probe] = await Promise.all([
      findSubtitlesForFile(resolved),
      probeMedia(resolved, media),
    ]);
    return {
      id: this.makeId(resolved),
      name: overrides.name || path.basename(resolved),
      path: resolved,
      size: st.size,
      kind: media.kind,
      ext: media.ext,
      mime: media.mime,
      browserNative: media.browserNative,
      duration: probe.duration,
      durationFloat: probe.durationFloat || probe.duration,
      fps: probe.fps || 24,
      resolution: probe.resolution,
      videoCodec: probe.videoCodec,
      audioCodec: probe.audioCodec,
      audioTracks: probe.audioTracks || [],
      needsTranscode: probe.needsTranscode,
      canRemuxVideo: probe.canRemuxVideo,
      canRemuxAudio: probe.canRemuxAudio,
      enabled: overrides.enabled !== false,
      addedAt: overrides.addedAt || Date.now(),
      subtitles: subs.map((s) => ({
        id: this.makeId(s.fullPath),
        label: s.label,
        fileName: s.fileName,
        fullPath: s.fullPath,
        ext: s.ext,
      })),
    };
  }

  async load() {
    try {
      const raw = await fsp.readFile(this.stateFile, 'utf8');
      const saved = JSON.parse(raw);
      if (typeof saved.live === 'boolean') this.state.live = saved.live;
      if (typeof saved.pinEnabled === 'boolean') this.state.pinEnabled = saved.pinEnabled;
      if (typeof saved.pin === 'string' && /^\d{4}$/.test(saved.pin)) this.state.pin = saved.pin;
      if (typeof saved.selectedIp === 'string') this.state.selectedIp = saved.selectedIp;
      if (Array.isArray(saved.items)) {
        const valid = [];
        for (const item of saved.items) {
          if (!item || typeof item.path !== 'string') continue;
          try {
            const st = await fsp.stat(item.path);
            if (!st.isFile()) continue;
            const media = classifyMedia(item.path);
            if (!media) continue;
            valid.push(await this.buildMediaItem(item.path, st, media, item));
          } catch {
            // Skip missing/moved file
          }
        }
        this.state.items = valid;
      }
    } catch {
      // Fresh state
    }
  }

  async save() {
    const payload = {
      live: this.state.live,
      pinEnabled: this.state.pinEnabled,
      pin: this.state.pin,
      selectedIp: this.state.selectedIp,
      items: this.state.items.map((it) => ({
        path: it.path,
        name: it.name,
        enabled: it.enabled,
        addedAt: it.addedAt,
      })),
    };
    const tmpFile = `${this.stateFile}.tmp`;
    await fsp.writeFile(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
    await fsp.rename(tmpFile, this.stateFile);
  }

  getWatchUrlInfo(includeQrAndUrl = true) {
    const adapters = getLanAddresses();
    let chosen = adapters.find((a) => a.address === this.state.selectedIp);
    if (!chosen) chosen = adapters[0] || { address: '127.0.0.1', name: 'Loopback' };
    const baseUrl = `http://${chosen.address}:${this.port}`;
    const fullUrl = this.state.pinEnabled ? `${baseUrl}/?pin=${this.state.pin}` : baseUrl;
    let qrSvg = '';
    if (includeQrAndUrl) {
      try {
        qrSvg = generateQrSvg(fullUrl);
      } catch {
        qrSvg = '';
      }
    }
    return {
      adapters,
      activeIp: chosen.address,
      port: this.port,
      baseUrl,
      watchUrl: includeQrAndUrl ? fullUrl : '',
      qrSvg,
    };
  }

  getItemDirectAccess(item) {
    const net = this.getWatchUrlInfo(false);
    const params = new URLSearchParams();
    if (this.state.pinEnabled) params.set('pin', this.state.pin);
    params.set('play', item.id);
    const directPlayerUrl = `${net.baseUrl}/?${params.toString()}`;
    const rawStreamUrl = this.state.pinEnabled
      ? `${net.baseUrl}/stream/${item.id}?pin=${this.state.pin}`
      : `${net.baseUrl}/stream/${item.id}`;
    let qrSvg = '';
    try {
      qrSvg = generateQrSvg(directPlayerUrl);
    } catch {
      qrSvg = '';
    }
    return {
      id: item.id,
      name: item.name,
      directPlayerUrl,
      rawStreamUrl,
      qrSvg,
    };
  }

  buildWatchPayload() {
    const enabledItems = this.state.live ? this.state.items.filter((i) => i.enabled) : [];
    return {
      live: this.state.live,
      pinEnabled: this.state.pinEnabled,
      hasFfmpeg: this.hasFfmpeg,
      items: enabledItems.map((i) => ({
        id: i.id,
        name: i.name,
        size: i.size,
        kind: i.kind,
        ext: i.ext,
        mime: i.mime,
        browserNative: i.browserNative,
        needsTranscode: i.needsTranscode,
        duration: i.duration,
        resolution: i.resolution,
        audioTracks: i.audioTracks || [],
        subtitles: i.subtitles.map((s) => ({ id: s.id, label: s.label })),
      })),
    };
  }

  buildHostPayload() {
    const enabledCount = this.state.items.filter((i) => i.enabled).length;
    const ready = this.state.live && enabledCount > 0;
    const net = this.getWatchUrlInfo(ready);
    return {
      live: this.state.live,
      ready,
      pinEnabled: this.state.pinEnabled,
      pin: this.state.pin,
      hasFfmpeg: this.hasFfmpeg,
      videoEncoder: this.videoEncoder,
      network: net,
      items: this.state.items,
      stats: {
        totalCount: this.state.items.length,
        liveCount: this.state.live ? enabledCount : 0,
        enabledCount,
        phoneViewers: this.watchSseClients.size,
        activeStreams: Array.from(this.activeStreams.values()),
      },
    };
  }

  broadcastUpdates() {
    const hostMsg = `data: ${JSON.stringify(this.buildHostPayload())}\n\n`;
    for (const rawRes of this.hostSseClients) {
      rawRes.write(hostMsg);
    }
    const watchMsg = `data: ${JSON.stringify(this.buildWatchPayload())}\n\n`;
    for (const rawRes of this.watchSseClients) {
      rawRes.write(watchMsg);
    }
  }

  async addMediaFiles(pathsList) {
    const added = [];
    const existingPaths = new Set(this.state.items.map((i) => path.resolve(i.path).toLowerCase()));

    for (const rawPath of pathsList) {
      if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const resolved = path.resolve(rawPath);
      const key = resolved.toLowerCase();
      if (existingPaths.has(key)) continue;

      try {
        const st = await fsp.stat(resolved);
        if (!st.isFile()) continue;
        const media = classifyMedia(resolved);
        if (!media) continue;
        const item = await this.buildMediaItem(resolved, st, media);
        this.state.items.push(item);
        existingPaths.add(key);
        added.push(item);
      } catch {
        // Skip unreadable
      }
    }

    if (added.length > 0) {
      await this.save();
      this.broadcastUpdates();
    }
    return added;
  }

  checkPinRateLimit(ip) {
    const now = Date.now();
    const rec = this.pinAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
      return { blocked: false };
    }
    if (rec.count >= 8) {
      return { blocked: true, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
    }
    return { blocked: false };
  }

  recordPinFailure(ip) {
    const now = Date.now();
    const rec = this.pinAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
      this.pinAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
    } else {
      rec.count += 1;
    }
  }

  clearPinFailures(ip) {
    this.pinAttempts.delete(ip);
  }
}

module.exports = { LibraryStore };
