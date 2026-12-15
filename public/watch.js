(() => {
  'use strict';

  const els = {
    watchDot: document.getElementById('watch-dot'),
    watchStatusText: document.getElementById('watch-status-text'),
    pinGate: document.getElementById('pin-gate'),
    pinForm: document.getElementById('pin-form'),
    pinCodeInput: document.getElementById('pin-code-input'),
    pinError: document.getElementById('pin-error'),
    pausedBanner: document.getElementById('paused-banner'),
    playerStage: document.getElementById('player-stage'),
    videoShell: document.getElementById('video-shell'),
    videoEl: document.getElementById('video-el'),
    audioShell: document.getElementById('audio-shell'),
    audioTitle: document.getElementById('audio-title'),
    audioEl: document.getElementById('audio-el'),
    nowTitle: document.getElementById('now-title'),
    nowSub: document.getElementById('now-sub'),
    seekBarWrap: document.getElementById('seek-bar-wrap'),
    seekSlider: document.getElementById('seek-slider'),
    timeCur: document.getElementById('time-cur'),
    timeDur: document.getElementById('time-dur'),
    prevBtn: document.getElementById('prev-btn'),
    back30Btn: document.getElementById('back30-btn'),
    back10Btn: document.getElementById('back10-btn'),
    fwd10Btn: document.getElementById('fwd10-btn'),
    fwd30Btn: document.getElementById('fwd30-btn'),
    fwd5mBtn: document.getElementById('fwd5m-btn'),
    speedBtn: document.getElementById('speed-btn'),
    nextBtn: document.getElementById('next-btn'),
    qualitySelect: document.getElementById('quality-select'),
    audioSelect: document.getElementById('audio-select'),
    compatBtn: document.getElementById('compat-btn'),
    librarySection: document.getElementById('library-section'),
    libraryEmpty: document.getElementById('library-empty'),
    watchList: document.getElementById('watch-list'),
    watchSearchInput: document.getElementById('watch-search-input'),
    filterPills: Array.from(document.querySelectorAll('.filter-pill')),
  };

  let libraryState = { live: true, hasFfmpeg: false, items: [] };
  let activeFilter = 'all';
  let activeId = null;
  let requestedPlayId = new URLSearchParams(window.location.search).get('play');
  let forceCompat = false;
  let selectedQuality = '720p';
  let selectedAudioIndex = 0;
  let isDraggingSlider = false;
  const speeds = [1, 1.25, 1.5, 2];
  let speedIndex = 0;
  let sseSource = null;
  let hlsInstance = null;

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const val = bytes / 1024 ** idx;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return null;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }

  function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const total = Math.floor(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function buildMetaString(item) {
    const parts = [formatBytes(item.size)];
    const dur = formatDuration(item.duration);
    if (dur) parts.push(dur);
    if (item.resolution) parts.push(item.resolution);
    parts.push(item.ext.replace('.', '').toUpperCase());
    return parts.join(' · ');
  }

  function createIcon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (kind === 'audio') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M9 18V5l12-2v13');
      const c1 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c1.setAttribute('cx', '6');
      c1.setAttribute('cy', '18');
      c1.setAttribute('r', '3');
      const c2 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c2.setAttribute('cx', '18');
      c2.setAttribute('cy', '16');
      c2.setAttribute('r', '3');
      svg.append(p, c1, c2);
    } else {
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', '2');
      r.setAttribute('y', '4');
      r.setAttribute('width', '20');
      r.setAttribute('height', '16');
      r.setAttribute('rx', '2');
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
      poly.setAttribute('points', '10,8 16,12 10,16');
      svg.append(r, poly);
    }
    return svg;
  }

  function activeItem() {
    return libraryState.items.find((i) => i.id === activeId) || null;
  }

  function activeMediaEl() {
    const item = activeItem();
    return item?.kind === 'audio' ? els.audioEl : els.videoEl;
  }

  function getFilteredItems() {
    const query = els.watchSearchInput.value.trim().toLowerCase();
    return libraryState.items.filter((item) => {
      if (activeFilter !== 'all' && item.kind !== activeFilter) return false;
      if (query && !item.name.toLowerCase().includes(query)) return false;
      return true;
    });
  }

  function savePlaybackPos(id, timeSec) {
    if (!id || !Number.isFinite(timeSec) || timeSec < 3) return;
    try {
      localStorage.setItem(`filelive_pos_${id}`, String(Math.floor(timeSec)));
    } catch {
      // Ignore storage restrictions
    }
  }

  function getSavedPos(id) {
    try {
      const v = Number.parseInt(localStorage.getItem(`filelive_pos_${id}`) || '0', 10);
      return Number.isFinite(v) && v > 3 ? v : 0;
    } catch {
      return 0;
    }
  }

  function destroyHls() {
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }
  }

  function stopBothMedia() {
    destroyHls();
    els.videoEl.pause();
    els.videoEl.removeAttribute('src');
    els.videoEl.replaceChildren();
    els.videoEl.load();

    els.audioEl.pause();
    els.audioEl.removeAttribute('src');
    els.audioEl.load();
  }

  function buildHlsUrl(item, startAt = 0) {
    const params = new URLSearchParams({
      quality: selectedQuality,
      audio: String(selectedAudioIndex),
      start: String(Math.max(0, Math.floor(startAt))),
    });
    return `/hls/${item.id}/playlist.m3u8?${params.toString()}`;
  }

  function buildStreamUrl(item, useCompat, startAt = 0) {
    if (!useCompat) return `/stream/${item.id}?compat=0`;
    const params = new URLSearchParams({
      compat: '1',
      quality: selectedQuality,
      audio: String(selectedAudioIndex),
      start: String(Math.max(0, Math.floor(startAt))),
    });
    return `/stream/${item.id}?${params.toString()}`;
  }

  function effectiveDuration(item) {
    const el = activeMediaEl();
    if (el && Number.isFinite(el.duration) && el.duration > 0) return el.duration;
    return item?.duration || 0;
  }

  function syncSeekUi() {
    const item = activeItem();
    const dur = effectiveDuration(item);
    if (!item || !dur) {
      els.seekBarWrap.hidden = true;
      return;
    }
    const el = activeMediaEl();
    els.seekBarWrap.hidden = false;
    els.seekSlider.max = String(Math.floor(dur));
    els.timeDur.textContent = formatClock(dur);
    if (!isDraggingSlider && el) {
      const cur = Math.min(dur, Math.floor(el.currentTime || 0));
      els.seekSlider.value = String(cur);
      els.timeCur.textContent = formatClock(cur);
    }
  }

  function playItem(item, compatOverride = null, explicitStartSec = null) {
    if (!item) return;
    const switchedItem = activeId !== item.id;
    activeId = item.id;

    if (switchedItem) {
      selectedAudioIndex = 0;
    }

    const defaultCompat = Boolean(libraryState.hasFfmpeg && (!item.browserNative || item.needsTranscode));
    const useCompat = compatOverride === null ? defaultCompat : compatOverride;
    forceCompat = useCompat;

    stopBothMedia();

    els.playerStage.hidden = false;
    els.nowTitle.textContent = item.name;
    const idx = libraryState.items.findIndex((i) => i.id === item.id);
    const trackCounter = libraryState.items.length > 1 && idx !== -1 ? `${idx + 1}/${libraryState.items.length} · ` : '';
    els.nowSub.textContent = `${trackCounter}${buildMetaString(item)}`;

    const resumeAt = explicitStartSec !== null ? explicitStartSec : getSavedPos(item.id);
    const boundedStart =
      item.duration && resumeAt > item.duration - 10 ? 0 : Math.max(0, Math.floor(resumeAt));

    els.compatBtn.hidden = !libraryState.hasFfmpeg;
    els.compatBtn.setAttribute('aria-pressed', String(useCompat));
    els.qualitySelect.hidden = !(useCompat && item.kind === 'video');
    els.qualitySelect.value = selectedQuality;

    if (useCompat && item.audioTracks && item.audioTracks.length > 1) {
      els.audioSelect.hidden = false;
      els.audioSelect.replaceChildren();
      for (const tr of item.audioTracks) {
        const opt = document.createElement('option');
        opt.value = String(tr.index);
        opt.textContent = tr.label;
        if (tr.index === selectedAudioIndex) opt.selected = true;
        els.audioSelect.append(opt);
      }
    } else {
      els.audioSelect.hidden = true;
    }

    if (item.kind === 'audio') {
      els.videoShell.hidden = true;
      els.audioShell.hidden = false;
      els.audioTitle.textContent = item.name;
      els.audioEl.src = buildStreamUrl(item, useCompat, boundedStart);
      els.audioEl.playbackRate = speeds[speedIndex];
      els.audioEl.onloadedmetadata = () => {
        if (!useCompat && boundedStart > 0 && boundedStart < (els.audioEl.duration || Infinity) - 5) {
          els.audioEl.currentTime = boundedStart;
        }
        syncSeekUi();
      };
      els.audioEl.play().catch(() => {});
    } else {
      els.audioShell.hidden = true;
      els.videoShell.hidden = false;

      if (item.subtitles && item.subtitles.length > 0) {
        item.subtitles.forEach((sub, subIdx) => {
          const track = document.createElement('track');
          track.kind = 'subtitles';
          track.label = sub.label;
          track.srclang = 'en';
          track.src = `/subtitles/${item.id}/${sub.id}`;
          if (subIdx === 0) track.default = true;
          els.videoEl.append(track);
        });
      }

      if (useCompat && item.duration && window.Hls && window.Hls.isSupported()) {
        const hlsUrl = buildHlsUrl(item, boundedStart);
        hlsInstance = new window.Hls({
          maxBufferLength: 32,
          maxMaxBufferLength: 60,
          manifestLoadingTimeOut: 25000,
          fragLoadingTimeOut: 30000,
          fragLoadingRetryDelay: 800,
          fragLoadingMaxRetry: 6,
          startPosition: boundedStart,
        });
        hlsInstance.loadSource(hlsUrl);
        hlsInstance.attachMedia(els.videoEl);
        hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
          els.videoEl.playbackRate = speeds[speedIndex];
          els.videoEl.play().catch(() => {});
          syncSeekUi();
        });
      } else if (useCompat && item.duration && els.videoEl.canPlayType('application/vnd.apple.mpegurl')) {
        els.videoEl.src = buildHlsUrl(item, boundedStart);
        els.videoEl.playbackRate = speeds[speedIndex];
        els.videoEl.onloadedmetadata = () => {
          if (boundedStart > 0) els.videoEl.currentTime = boundedStart;
          syncSeekUi();
        };
        els.videoEl.play().catch(() => {});
      } else {
        els.videoEl.src = buildStreamUrl(item, useCompat, boundedStart);
        els.videoEl.playbackRate = speeds[speedIndex];
        els.videoEl.onloadedmetadata = () => {
          if (!useCompat && boundedStart > 0 && boundedStart < (els.videoEl.duration || Infinity) - 10) {
            els.videoEl.currentTime = boundedStart;
          }
          syncSeekUi();
        };
        els.videoEl.play().catch(() => {});
      }
    }

    syncSeekUi();
    updateNavButtons();
    renderPlaylist();
  }

  function seekToAbsolute(targetSec) {
    const item = activeItem();
    const el = activeMediaEl();
    if (!item || !el) return;

    const dur = effectiveDuration(item);
    const clamped = Math.max(0, dur ? Math.min(dur - 2, targetSec) : targetSec);
    el.currentTime = clamped;
    syncSeekUi();
  }

  function updateNavButtons() {
    const list = libraryState.items;
    const idx = list.findIndex((i) => i.id === activeId);
    els.prevBtn.disabled = idx <= 0;
    els.nextBtn.disabled = idx === -1 || idx >= list.length - 1;
  }

  function renderPlaylist() {
    const filtered = getFilteredItems();
    els.watchList.replaceChildren();
    els.libraryEmpty.hidden = libraryState.items.length > 0 || !libraryState.live;

    if (libraryState.items.length > 0 && filtered.length === 0) {
      const li = document.createElement('li');
      li.className = 'notice-card';
      li.textContent = 'No matching files found.';
      els.watchList.append(li);
      return;
    }

    for (const item of filtered) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'watch-item-btn';
      btn.setAttribute('aria-current', item.id === activeId ? 'true' : 'false');

      const badge = document.createElement('span');
      badge.className = 'item-badge';
      badge.dataset.kind = item.kind;
      badge.append(createIcon(item.kind));

      const textWrap = document.createElement('span');
      textWrap.className = 'item-text';

      const title = document.createElement('div');
      title.className = 'item-title';
      title.textContent = item.name;

      const meta = document.createElement('div');
      meta.className = 'item-meta tabular';
      meta.textContent = buildMetaString(item);

      textWrap.append(title, meta);

      const chip = document.createElement('span');
      chip.className = 'play-chip';
      chip.textContent = item.id === activeId ? 'Playing' : 'Play';

      btn.append(badge, textWrap, chip);
      btn.addEventListener('click', () => playItem(item, null));
      li.append(btn);
      els.watchList.append(li);
    }
  }

  function applyLibraryState(data) {
    libraryState = data;
    els.pinGate.hidden = true;
    els.librarySection.hidden = false;

    els.watchDot.dataset.live = String(data.live);
    if (!data.live) {
      els.watchStatusText.textContent = 'Paused';
      els.pausedBanner.hidden = false;
      els.playerStage.hidden = true;
      stopBothMedia();
    } else {
      els.pausedBanner.hidden = true;
      const count = data.items.length;
      els.watchStatusText.textContent = `${count} ${count === 1 ? 'file' : 'files'} live`;

      if (activeId) {
        const stillThere = data.items.find((i) => i.id === activeId);
        if (!stillThere) {
          activeId = null;
          els.playerStage.hidden = true;
          stopBothMedia();
        }
      }
      if (!activeId && requestedPlayId) {
        const target = data.items.find((i) => i.id === requestedPlayId);
        requestedPlayId = null;
        if (target) playItem(target, null);
      }
      if (!activeId && data.items.length === 1) {
        playItem(data.items[0], null);
      }
    }

    updateNavButtons();
    renderPlaylist();
  }

  async function initWatch() {
    const params = new URLSearchParams(window.location.search);
    const urlPin = params.get('pin');
    const fetchUrl = urlPin ? `/api/watch/library?pin=${encodeURIComponent(urlPin)}` : '/api/watch/library';

    const res = await fetch(fetchUrl);
    if (res.status === 401) {
      els.pinGate.hidden = false;
      els.librarySection.hidden = true;
      els.playerStage.hidden = true;
      els.watchDot.dataset.live = 'false';
      els.watchStatusText.textContent = 'Locked';
      return;
    }

    if (urlPin) {
      params.delete('pin');
      const nextSearch = params.toString();
      history.replaceState(null, '', window.location.pathname + (nextSearch ? `?${nextSearch}` : ''));
    }

    const data = await res.json();
    applyLibraryState(data);
    connectEvents();
  }

  function connectEvents() {
    if (sseSource) sseSource.close();
    sseSource = new EventSource('/api/watch/events');
    sseSource.onmessage = (e) => {
      try {
        applyLibraryState(JSON.parse(e.data));
      } catch {
        // Ignore parse error
      }
    };
    sseSource.onerror = () => {
      sseSource.close();
      setTimeout(connectEvents, 3000);
    };
  }

  els.pinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.pinError.hidden = true;
    const pin = els.pinCodeInput.value.trim();
    const res = await fetch('/api/watch/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    if (!res.ok) {
      els.pinError.textContent = 'Incorrect PIN. Check Host Studio on your laptop.';
      els.pinError.hidden = false;
      return;
    }
    await initWatch();
  });

  els.back30Btn.addEventListener('click', () => seekToAbsolute((activeMediaEl()?.currentTime || 0) - 30));
  els.back10Btn.addEventListener('click', () => seekToAbsolute((activeMediaEl()?.currentTime || 0) - 10));
  els.fwd10Btn.addEventListener('click', () => seekToAbsolute((activeMediaEl()?.currentTime || 0) + 10));
  els.fwd30Btn.addEventListener('click', () => seekToAbsolute((activeMediaEl()?.currentTime || 0) + 30));
  els.fwd5mBtn.addEventListener('click', () => seekToAbsolute((activeMediaEl()?.currentTime || 0) + 300));

  els.seekSlider.addEventListener('input', () => {
    isDraggingSlider = true;
    els.timeCur.textContent = formatClock(Number(els.seekSlider.value));
  });
  els.seekSlider.addEventListener('change', () => {
    isDraggingSlider = false;
    seekToAbsolute(Number(els.seekSlider.value));
  });

  els.qualitySelect.addEventListener('change', () => {
    selectedQuality = els.qualitySelect.value;
    const item = activeItem();
    const pos = activeMediaEl()?.currentTime || 0;
    if (item) playItem(item, true, pos);
  });

  els.audioSelect.addEventListener('change', () => {
    selectedAudioIndex = Number.parseInt(els.audioSelect.value, 10) || 0;
    const item = activeItem();
    const pos = activeMediaEl()?.currentTime || 0;
    if (item) playItem(item, true, pos);
  });

  els.speedBtn.addEventListener('click', () => {
    speedIndex = (speedIndex + 1) % speeds.length;
    const rate = speeds[speedIndex];
    els.speedBtn.textContent = `${rate.toFixed(rate % 1 === 0 ? 1 : 2)}x`;
    els.videoEl.playbackRate = rate;
    els.audioEl.playbackRate = rate;
  });

  els.prevBtn.addEventListener('click', () => {
    const idx = libraryState.items.findIndex((i) => i.id === activeId);
    if (idx > 0) playItem(libraryState.items[idx - 1], null);
  });

  els.nextBtn.addEventListener('click', () => {
    const idx = libraryState.items.findIndex((i) => i.id === activeId);
    if (idx !== -1 && idx < libraryState.items.length - 1) {
      playItem(libraryState.items[idx + 1], null);
    }
  });

  els.compatBtn.addEventListener('click', () => {
    const item = activeItem();
    const pos = activeMediaEl()?.currentTime || 0;
    if (item) playItem(item, !forceCompat, pos);
  });

  for (const el of [els.videoEl, els.audioEl]) {
    el.addEventListener('timeupdate', () => {
      savePlaybackPos(activeId, el.currentTime);
      syncSeekUi();
    });
    el.addEventListener('ended', () => {
      const idx = libraryState.items.findIndex((i) => i.id === activeId);
      if (idx !== -1 && idx < libraryState.items.length - 1) {
        playItem(libraryState.items[idx + 1], null);
      }
    });
  }

  for (const pill of els.filterPills) {
    pill.addEventListener('click', () => {
      activeFilter = pill.dataset.filter;
      for (const p of els.filterPills) {
        p.setAttribute('aria-pressed', String(p === pill));
      }
      renderPlaylist();
    });
  }

  els.watchSearchInput.addEventListener('input', renderPlaylist);

  initWatch();
})();
