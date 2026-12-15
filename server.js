'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Fastify = require('fastify');

const { HlsSessionManager, QUALITY_PROFILES, SEGMENT_SECONDS } = require('./lib/hlsManager');
const {
  browseDirectory,
  checkFfmpegAvailable,
  detectBestVideoEncoder,
  getExploreRoots,
  openNativeWindowsFilePicker,
  openNativeWindowsFolderPicker,
  srtToVtt,
  streamFileWithRanges,
  streamWithFfmpeg,
} = require('./lib/media');
const { isLocalhostAddress } = require('./lib/network');
const { LibraryStore } = require('./lib/store');

const PORT = Number.parseInt(process.env.PORT || '8765', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const HLS_JS_PATH = path.join(__dirname, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
const STATE_FILE = path.join(__dirname, 'state.json');

const store = new LibraryStore(STATE_FILE, PORT);
const hlsManager = new HlsSessionManager();

const STATIC_MIMES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      map[k] = decodeURIComponent(v);
    } catch {
      map[k] = v;
    }
  }
  return map;
}

function isAuthorizedWatch(req) {
  if (!store.state.pinEnabled) return true;
  if (isLocalhostAddress(req.socket.remoteAddress)) return true;
  const queryPin = req.query?.pin;
  const headerPin = req.headers['x-stream-pin'];
  const cookies = parseCookies(req.headers.cookie);
  return queryPin === store.state.pin || headerPin === store.state.pin || cookies.filelive_pin === store.state.pin;
}

async function sendStaticFile(reply, fullPath, cacheControl = 'no-cache') {
  try {
    const content = await fsp.readFile(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    const mime = STATIC_MIMES[ext] || 'application/octet-stream';
    reply.header('Cache-Control', cacheControl);
    if (ext === '.html') {
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
      );
    }
    return reply.type(mime).send(content);
  } catch {
    return reply.code(404).send({ error: 'Asset not found' });
  }
}

function buildApp() {
  const app = Fastify({
    logger: { level: 'warn' },
    disableRequestLogging: true,
    bodyLimit: 1024 * 1024,
  });

  // Allow bodyless DELETE/POST requests even if client sets Content-Type: application/json
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const trimmed = body.trim();
    if (!trimmed) return done(null, {});
    try {
      done(null, JSON.parse(trimmed));
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Security headers across responses
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    return payload;
  });

  // Root & UI Pages
  app.get('/', async (req, reply) => {
    const isLocal = isLocalhostAddress(req.socket.remoteAddress);
    if (isLocal && req.query?.view !== 'phone') {
      return sendStaticFile(reply, path.join(PUBLIC_DIR, 'host.html'));
    }
    return sendStaticFile(reply, path.join(PUBLIC_DIR, 'watch.html'));
  });

  app.get('/host', async (req, reply) => {
    if (!isLocalhostAddress(req.socket.remoteAddress)) {
      return reply.code(403).send({ error: 'Host Studio is only accessible from the laptop itself.' });
    }
    return sendStaticFile(reply, path.join(PUBLIC_DIR, 'host.html'));
  });

  app.get('/watch', async (_req, reply) => {
    return sendStaticFile(reply, path.join(PUBLIC_DIR, 'watch.html'));
  });

  for (const file of ['common.css', 'host.css', 'host.js', 'watch.css', 'watch.js']) {
    app.get(`/${file}`, async (_req, reply) => {
      return sendStaticFile(reply, path.join(PUBLIC_DIR, file));
    });
  }

  app.get('/vendor/hls.min.js', async (_req, reply) => {
    return sendStaticFile(reply, HLS_JS_PATH, 'public, max-age=86400');
  });

  // Host API Plugin (strictly localhost-only)
  app.register(async function hostRoutes(hostApp) {
    hostApp.addHook('preHandler', async (req, reply) => {
      if (!isLocalhostAddress(req.socket.remoteAddress)) {
        return reply.code(403).send({ error: 'Host API is restricted to localhost.' });
      }
    });

    hostApp.get('/state', async () => store.buildHostPayload());
    hostApp.get('/roots', async () => getExploreRoots());

    hostApp.get('/browse', async (req, reply) => {
      try {
        return await browseDirectory(req.query?.path || '');
      } catch (err) {
        return reply.code(400).send({ error: err.message });
      }
    });

    hostApp.post('/pick-files', async (_req, reply) => {
      try {
        const picked = await openNativeWindowsFilePicker();
        const added = await store.addMediaFiles(picked);
        return { pickedCount: picked.length, addedCount: added.length, state: store.buildHostPayload() };
      } catch (err) {
        return reply.code(500).send({ error: err.message });
      }
    });

    hostApp.post('/pick-folder', async (_req, reply) => {
      try {
        const folderPath = await openNativeWindowsFolderPicker();
        if (!folderPath) return { folderPath: null };
        const listing = await browseDirectory(folderPath);
        return { folderPath, listing };
      } catch (err) {
        return reply.code(500).send({ error: err.message });
      }
    });

    hostApp.post('/items', async (req) => {
      const body = req.body || {};
      let targets = Array.isArray(body.paths) ? body.paths : [];
      if (typeof body.folderPath === 'string' && body.folderPath.trim()) {
        const listing = await browseDirectory(body.folderPath);
        targets = targets.concat(listing.files.map((f) => f.path));
      }
      const added = await store.addMediaFiles(targets);
      return { addedCount: added.length, state: store.buildHostPayload() };
    });

    hostApp.delete('/items', async () => {
      for (const it of store.state.items) {
        await hlsManager.stopItemSessions(it.id);
      }
      store.state.items = [];
      await store.save();
      store.broadcastUpdates();
      return store.buildHostPayload();
    });

    hostApp.post('/items/bulk', async (req) => {
      const body = req.body || {};
      if (body.action === 'enableAll' || body.action === 'hideAll') {
        const flag = body.action === 'enableAll';
        for (const it of store.state.items) {
          it.enabled = flag;
          if (!flag) await hlsManager.stopItemSessions(it.id);
        }
        await store.save();
        store.broadcastUpdates();
      }
      return store.buildHostPayload();
    });

    hostApp.get('/items/:id/qr', async (req, reply) => {
      const item = store.state.items.find((i) => i.id === req.params.id);
      if (!item) return reply.code(404).send({ error: 'Item not found' });
      return store.getItemDirectAccess(item);
    });

    hostApp.post('/items/:id/move', async (req, reply) => {
      const idx = store.state.items.findIndex((i) => i.id === req.params.id);
      if (idx === -1) return reply.code(404).send({ error: 'Item not found' });
      const dir = req.body?.direction;
      const targetIdx = dir === 'up' ? idx - 1 : idx + 1;
      if (targetIdx >= 0 && targetIdx < store.state.items.length) {
        const [moved] = store.state.items.splice(idx, 1);
        store.state.items.splice(targetIdx, 0, moved);
        await store.save();
        store.broadcastUpdates();
      }
      return store.buildHostPayload();
    });

    hostApp.patch('/items/:id', async (req, reply) => {
      const idx = store.state.items.findIndex((i) => i.id === req.params.id);
      if (idx === -1) return reply.code(404).send({ error: 'Item not found' });
      const body = req.body || {};
      if (typeof body.enabled === 'boolean') {
        store.state.items[idx].enabled = body.enabled;
        if (!body.enabled) await hlsManager.stopItemSessions(req.params.id);
      }
      if (typeof body.name === 'string' && body.name.trim()) {
        store.state.items[idx].name = body.name.trim();
      }
      await store.save();
      store.broadcastUpdates();
      return store.buildHostPayload();
    });

    hostApp.delete('/items/:id', async (req, reply) => {
      const idx = store.state.items.findIndex((i) => i.id === req.params.id);
      if (idx === -1) return reply.code(404).send({ error: 'Item not found' });
      await hlsManager.stopItemSessions(req.params.id);
      store.state.items.splice(idx, 1);
      await store.save();
      store.broadcastUpdates();
      return store.buildHostPayload();
    });

    hostApp.post('/live', async (req) => {
      store.state.live = Boolean(req.body?.live);
      if (!store.state.live) {
        for (const it of store.state.items) await hlsManager.stopItemSessions(it.id);
      }
      await store.save();
      store.broadcastUpdates();
      return store.buildHostPayload();
    });

    hostApp.post('/settings', async (req) => {
      const body = req.body || {};
      if (typeof body.pinEnabled === 'boolean') store.state.pinEnabled = body.pinEnabled;
      if (typeof body.pin === 'string' && /^\d{4}$/.test(body.pin)) store.state.pin = body.pin;
      if (typeof body.selectedIp === 'string' || body.selectedIp === null) store.state.selectedIp = body.selectedIp;
      await store.save();
      store.broadcastUpdates();
      return store.buildHostPayload();
    });

    hostApp.get('/events', async (req, reply) => {
      reply.hijack();
      const rawRes = reply.raw;
      rawRes.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      rawRes.write(`data: ${JSON.stringify(store.buildHostPayload())}\n\n`);
      store.hostSseClients.add(rawRes);
      req.raw.on('close', () => store.hostSseClients.delete(rawRes));
    });
  }, { prefix: '/api/host' });

  // Phone Watch APIs
  app.post('/api/watch/auth', async (req, reply) => {
    if (!store.state.pinEnabled) return { authorized: true };
    const ip = req.socket.remoteAddress || 'unknown';
    const limit = store.checkPinRateLimit(ip);
    if (limit.blocked) {
      return reply.code(429).send({ authorized: false, error: `Too many attempts. Try again in ${limit.retryAfterSec}s.` });
    }
    if (String(req.body?.pin || '').trim() === store.state.pin) {
      store.clearPinFailures(ip);
      reply.header('Set-Cookie', `filelive_pin=${encodeURIComponent(store.state.pin)}; Path=/; HttpOnly; SameSite=Lax`);
      return { authorized: true };
    }
    store.recordPinFailure(ip);
    return reply.code(401).send({ authorized: false, error: 'Incorrect 4-digit PIN' });
  });

  app.get('/api/watch/library', async (req, reply) => {
    if (!isAuthorizedWatch(req)) {
      return reply.code(401).send({ pinRequired: true, error: 'PIN required' });
    }
    const qPin = req.query?.pin;
    if (store.state.pinEnabled && qPin === store.state.pin) {
      reply.header('Set-Cookie', `filelive_pin=${encodeURIComponent(store.state.pin)}; Path=/; HttpOnly; SameSite=Lax`);
    }
    return store.buildWatchPayload();
  });

  app.get('/api/watch/events', async (req, reply) => {
    if (!isAuthorizedWatch(req)) {
      return reply.code(401).send({ pinRequired: true });
    }
    reply.hijack();
    const rawRes = reply.raw;
    rawRes.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    rawRes.write(`data: ${JSON.stringify(store.buildWatchPayload())}\n\n`);
    store.watchSseClients.add(rawRes);
    store.broadcastUpdates();
    req.raw.on('close', () => {
      store.watchSseClients.delete(rawRes);
      store.broadcastUpdates();
    });
  });

  // Full-Duration VOD HLS Playlist & On-Demand Segment Delivery
  app.get('/hls/:itemId/playlist.m3u8', async (req, reply) => {
    if (!isAuthorizedWatch(req)) return reply.code(401).send('PIN required');
    if (!store.state.live) return reply.code(503).send('Stream is paused by the laptop host');
    if (!store.hasFfmpeg) return reply.code(501).send('FFmpeg unavailable for HLS');

    const item = store.state.items.find((i) => i.id === req.params.itemId && i.enabled);
    if (!item) return reply.code(404).send('Media item not found');

    const quality = QUALITY_PROFILES[req.query?.quality] ? req.query.quality : '720p';
    const audioIndex = Math.max(0, Number.parseInt(req.query?.audio || '0', 10) || 0);
    const startSec = Math.max(0, Number.parseFloat(req.query?.start || '0') || 0);
    const startSeg = Math.floor(startSec / SEGMENT_SECONDS);

    const manifest = hlsManager.buildVodManifest(item, quality, audioIndex);
    if (!manifest) {
      return reply.code(422).send({ error: 'Media duration unavailable for VOD HLS' });
    }

    // Pre-warm transcode worker at the starting/resume segment in background
    hlsManager.warmStart(item, quality, audioIndex, startSeg, store.videoEncoder).catch(() => {});

    reply.header('Cache-Control', 'no-store');
    return reply.type('application/vnd.apple.mpegurl; charset=utf-8').send(manifest);
  });

  app.get('/hls/v/:itemId/:quality/:audioIndex/:segName', async (req, reply) => {
    if (!isAuthorizedWatch(req)) return reply.code(401).send('PIN required');
    if (!store.state.live) return reply.code(503).send('Paused');
    if (!store.hasFfmpeg) return reply.code(501).send('FFmpeg unavailable');

    const item = store.state.items.find((i) => i.id === req.params.itemId && i.enabled);
    if (!item) return reply.code(404).send('Media item not found');

    const segMatch = /^seg_(\d+)\.ts$/.exec(req.params.segName || '');
    if (!segMatch) return reply.code(400).send('Invalid segment name');

    const segIndex = Number.parseInt(segMatch[1], 10);
    const quality = QUALITY_PROFILES[req.params.quality] ? req.params.quality : '720p';
    const audioIndex = Math.max(0, Number.parseInt(req.params.audioIndex || '0', 10) || 0);

    try {
      const seg = await hlsManager.getVodSegment(item, quality, audioIndex, segIndex, store.videoEncoder);
      reply.header('Content-Length', seg.size);
      reply.header('Cache-Control', 'private, max-age=300');
      return reply.type('video/mp2t').send(seg.stream);
    } catch (err) {
      return reply.code(500).send({ error: err.message });
    }
  });

  // Direct Range 206 Streaming (and fMP4 compat fallback)
  app.route({
    method: ['GET', 'HEAD'],
    url: '/stream/:id',
    handler: async (req, reply) => {
      if (!isAuthorizedWatch(req)) return reply.code(401).send('PIN required');
      if (!store.state.live) return reply.code(503).send('Stream is paused by the laptop host');

      const item = store.state.items.find((i) => i.id === req.params.id && i.enabled);
      if (!item) return reply.code(404).send('Media item not found or hidden');

      reply.hijack();
      const rawReq = req.raw;
      const rawRes = reply.raw;

      const streamKey = `${rawReq.socket.remoteAddress}:${rawReq.socket.remotePort}:${Date.now()}`;
      store.activeStreams.set(streamKey, {
        itemId: item.id,
        itemName: item.name,
        ip: rawReq.socket.remoteAddress || 'unknown',
        startedAt: Date.now(),
      });
      store.broadcastUpdates();

      const cleanupStream = () => {
        if (store.activeStreams.delete(streamKey)) {
          store.broadcastUpdates();
        }
      };
      rawRes.on('close', cleanupStream);
      rawReq.on('close', cleanupStream);

      const compatMode =
        req.query?.compat === '1' ||
        ((!item.browserNative || item.needsTranscode) && req.query?.compat !== '0' && store.hasFfmpeg);

      if (compatMode && store.hasFfmpeg && rawReq.method === 'GET') {
        const opts = {
          quality: req.query?.quality || '720p',
          audioIndex: req.query?.audio || '0',
          startSec: req.query?.start || '0',
        };
        return streamWithFfmpeg(item.path, item.kind, item, opts, rawReq, rawRes);
      }

      return streamFileWithRanges(item.path, item.mime, rawReq, rawRes);
    },
  });

  // Subtitle endpoint (.vtt or auto-converted .srt)
  app.get('/subtitles/:itemId/:subId', async (req, reply) => {
    if (!isAuthorizedWatch(req)) return reply.code(401).send('PIN required');
    const item = store.state.items.find((i) => i.id === req.params.itemId && i.enabled);
    const sub = item?.subtitles.find((s) => s.id === req.params.subId);
    if (!sub) return reply.code(404).send('Subtitle not found');
    try {
      const raw = await fsp.readFile(sub.fullPath, 'utf8');
      const vtt = sub.ext === '.srt' ? srtToVtt(raw) : raw;
      reply.header('Cache-Control', 'no-cache');
      return reply.type('text/vtt; charset=utf-8').send(vtt);
    } catch {
      return reply.code(404).send('Subtitle unreadable');
    }
  });

  return app;
}

function openBrowser(url) {
  if (process.argv.includes('--no-open')) return;
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
}

async function main() {
  store.hasFfmpeg = await checkFfmpegAvailable();
  store.videoEncoder = await detectBestVideoEncoder();
  await hlsManager.init();
  await store.load();

  const app = buildApp();

  const heartbeat = setInterval(() => {
    for (const r of store.hostSseClients) r.write(': ping\n\n');
    for (const r of store.watchSseClients) r.write(': ping\n\n');
  }, 20000);
  heartbeat.unref();

  const shutdown = async () => {
    clearInterval(heartbeat);
    await hlsManager.shutdown();
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await app.listen({ port: PORT, host: '0.0.0.0' });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n  Port ${PORT} is already in use. File Live may already be running at http://localhost:${PORT}/host\n`);
      process.exit(1);
    }
    throw err;
  }

  const net = store.getWatchUrlInfo(true);
  console.log('');
  console.log('  ======================================================');
  console.log('   FILE LIVE  -  Fastify + HLS Media Streaming Server');
  console.log('  ======================================================');
  console.log(`   Laptop Host UI : http://localhost:${PORT}/host`);
  console.log(`   Phone Player   : ${net.baseUrl}`);
  if (net.adapters.length > 1) {
    console.log('   Other LAN IPs  :');
    for (const a of net.adapters.slice(1, 4)) {
      console.log(`                    http://${a.address}:${PORT} (${a.name})`);
    }
  }
  console.log(`   Stream Engine  : ${store.hasFfmpeg ? `HLS + ${store.videoEncoder}` : 'Direct Range 206'}`);
  console.log('  ======================================================');
  console.log('   Keep this window open while watching on your phone.');
  console.log('   Press Ctrl+C to stop sharing.');
  console.log('');
  openBrowser(`http://localhost:${PORT}/host`);
}

main();
