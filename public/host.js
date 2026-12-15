(() => {
  'use strict';

  const els = {
    livePill: document.getElementById('live-pill'),
    livePillText: document.getElementById('live-pill-text'),
    toggleLiveBtn: document.getElementById('toggle-live-btn'),
    pickFilesBtn: document.getElementById('pick-files-btn'),
    pickFolderBtn: document.getElementById('pick-folder-btn'),
    clearAllBtn: document.getElementById('clear-all-btn'),
    renderProgress: document.getElementById('render-progress'),
    renderProgressText: document.getElementById('render-progress-text'),
    queueSummary: document.getElementById('queue-summary'),
    liveListEmpty: document.getElementById('live-list-empty'),
    liveList: document.getElementById('live-list'),

    folderDisclosure: document.getElementById('folder-disclosure'),
    quickRoots: document.getElementById('quick-roots'),
    upDirBtn: document.getElementById('up-dir-btn'),
    pathInput: document.getElementById('path-input'),
    goPathBtn: document.getElementById('go-path-btn'),
    explorerFilter: document.getElementById('explorer-filter'),
    selectAllVisibleBtn: document.getElementById('select-all-visible-btn'),
    addSelectedBtn: document.getElementById('add-selected-btn'),
    explorerStatus: document.getElementById('explorer-status'),
    explorerList: document.getElementById('explorer-list'),

    viewerCount: document.getElementById('viewer-count'),
    connectLocked: document.getElementById('connect-locked'),
    connectLockedTitle: document.getElementById('connect-locked-title'),
    connectLockedDesc: document.getElementById('connect-locked-desc'),
    resumeFromCardBtn: document.getElementById('resume-from-card-btn'),
    connectReady: document.getElementById('connect-ready'),
    qrContainer: document.getElementById('qr-container'),
    phoneUrlInput: document.getElementById('phone-url-input'),
    copyUrlBtn: document.getElementById('copy-url-btn'),
    adapterBlock: document.getElementById('adapter-block'),
    adapterSelect: document.getElementById('adapter-select'),
    pinToggle: document.getElementById('pin-toggle'),
    pinCodeRow: document.getElementById('pin-code-row'),
    pinInput: document.getElementById('pin-input'),
    savePinBtn: document.getElementById('save-pin-btn'),
    helpBtn: document.getElementById('help-btn'),
    helpDialog: document.getElementById('help-dialog'),

    itemQrDialog: document.getElementById('item-qr-dialog'),
    itemQrFilename: document.getElementById('item-qr-filename'),
    itemQrSvg: document.getElementById('item-qr-svg'),
    itemDirectUrl: document.getElementById('item-direct-url'),
    copyItemDirectBtn: document.getElementById('copy-item-direct-btn'),
    toast: document.getElementById('toast'),
  };

  let currentState = null;
  let currentListing = null;
  let rootsLoaded = false;
  let isRendering = false;
  const selectedPaths = new Set();
  let toastTimer = null;

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2600);
  }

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

  function renderSvgInto(container, svgMarkup) {
    if (!svgMarkup) {
      container.replaceChildren();
      return;
    }
    const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const svgNode = doc.documentElement;
    if (svgNode && svgNode.nodeName.toLowerCase() === 'svg') {
      container.replaceChildren(document.importNode(svgNode, true));
    }
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`${label} copied`);
    } catch {
      showToast('Copy failed — select and copy manually');
    }
  }

  function createSvgIcon(kind) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    if (kind === 'audio') {
      const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p1.setAttribute('d', 'M9 18V5l12-2v13');
      const c1 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c1.setAttribute('cx', '6');
      c1.setAttribute('cy', '18');
      c1.setAttribute('r', '3');
      const c2 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c2.setAttribute('cx', '18');
      c2.setAttribute('cy', '16');
      c2.setAttribute('r', '3');
      svg.append(p1, c1, c2);
    } else if (kind === 'folder') {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z');
      svg.append(p);
    } else if (kind === 'trash') {
      const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p1.setAttribute('d', 'M3 6h18');
      const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p2.setAttribute('d', 'M8 6V4h8v2');
      const p3 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p3.setAttribute('d', 'M19 6l-1 14H6L5 6');
      svg.append(p1, p2, p3);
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

  async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, {
      ...options,
      headers,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || data.message || `Request failed (${res.status})`);
    }
    return data;
  }

  function setRenderBusy(busy, label = 'Preparing media on backend...') {
    isRendering = busy;
    els.renderProgress.hidden = !busy;
    els.renderProgressText.textContent = label;
    els.pickFilesBtn.disabled = busy;
    els.pickFolderBtn.disabled = busy;
    els.addSelectedBtn.disabled = busy || selectedPaths.size === 0;
  }

  async function openDirectItemQr(item) {
    try {
      const info = await api(`/api/host/items/${item.id}/qr`);
      els.itemQrFilename.textContent = info.name;
      renderSvgInto(els.itemQrSvg, info.qrSvg);
      els.itemDirectUrl.value = info.directPlayerUrl;
      els.itemQrDialog.showModal();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderState(state) {
    currentState = state;
    const total = state.stats.totalCount;
    const liveCount = state.stats.liveCount;
    const hasAny = total > 0;

    // Header status
    els.livePill.dataset.live = String(state.ready);
    if (!hasAny) {
      els.livePillText.textContent = 'Waiting for files';
      els.toggleLiveBtn.hidden = true;
    } else if (!state.live) {
      els.livePillText.textContent = 'Paused';
      els.toggleLiveBtn.hidden = false;
      els.toggleLiveBtn.textContent = 'Go Live';
    } else if (liveCount === 0) {
      els.livePillText.textContent = 'Files paused';
      els.toggleLiveBtn.hidden = false;
      els.toggleLiveBtn.textContent = 'Go Live';
    } else {
      els.livePillText.textContent = 'Live';
      els.toggleLiveBtn.hidden = false;
      els.toggleLiveBtn.textContent = 'Pause';
    }

    // Queue summary
    els.queueSummary.textContent =
      total === 0
        ? 'No files selected'
        : `${liveCount} of ${total} ${total === 1 ? 'file' : 'files'} live`;

    els.clearAllBtn.hidden = total === 0;
    els.liveListEmpty.hidden = total > 0;
    els.liveList.hidden = total === 0;

    // Render live items safely
    els.liveList.replaceChildren();
    state.items.forEach((item) => {
      const li = document.createElement('li');
      li.className = 'media-row';
      li.dataset.enabled = String(item.enabled);

      const iconWrap = document.createElement('div');
      iconWrap.className = 'kind-icon';
      iconWrap.dataset.kind = item.kind;
      iconWrap.append(createSvgIcon(item.kind));

      const info = document.createElement('div');
      info.className = 'media-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'media-name';
      nameEl.textContent = item.name;
      nameEl.title = item.path;

      const meta = document.createElement('div');
      meta.className = 'media-meta tabular';
      const parts = [formatBytes(item.size)];
      const durText = formatDuration(item.duration);
      if (durText) parts.push(durText);
      if (item.resolution) parts.push(item.resolution);
      if (!item.browserNative || item.needsTranscode) {
        parts.push(state.hasFfmpeg ? 'Auto-transcode' : 'Unsupported');
      }
      if (item.subtitles && item.subtitles.length > 0) {
        parts.push(`${item.subtitles.length} subtitle${item.subtitles.length > 1 ? 's' : ''}`);
      }
      meta.textContent = parts.join(' · ');

      info.append(nameEl, meta);

      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const directBtn = document.createElement('button');
      directBtn.type = 'button';
      directBtn.className = 'action-btn';
      directBtn.textContent = 'QR & Link';
      directBtn.disabled = !state.ready || !item.enabled;
      directBtn.addEventListener('click', () => openDirectItemQr(item));

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'toggle-chip';
      toggleBtn.setAttribute('aria-pressed', String(item.enabled));
      toggleBtn.textContent = item.enabled ? 'Live' : 'Off';
      toggleBtn.addEventListener('click', async () => {
        try {
          const next = await api(`/api/host/items/${item.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !item.enabled }),
          });
          renderState(next);
        } catch (err) {
          showToast(err.message);
        }
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'remove-btn';
      delBtn.setAttribute('aria-label', `Remove ${item.name}`);
      delBtn.append(createSvgIcon('trash'));
      delBtn.addEventListener('click', async () => {
        try {
          const next = await api(`/api/host/items/${item.id}`, { method: 'DELETE' });
          renderState(next);
        } catch (err) {
          showToast(err.message);
        }
      });

      actions.append(directBtn, toggleBtn, delBtn);
      li.append(iconWrap, info, actions);
      els.liveList.append(li);
    });

    // Sidebar Connect Card
    const net = state.network;
    const viewers = state.stats.phoneViewers;
    els.viewerCount.hidden = viewers === 0;
    els.viewerCount.textContent = `${viewers} watching`;

    if (state.ready) {
      els.connectLocked.hidden = true;
      els.connectReady.hidden = false;
      els.phoneUrlInput.value = net.watchUrl;
      renderSvgInto(els.qrContainer, net.qrSvg);

      if (net.adapters.length > 1) {
        els.adapterBlock.hidden = false;
        els.adapterSelect.replaceChildren();
        for (const a of net.adapters) {
          const opt = document.createElement('option');
          opt.value = a.address;
          opt.textContent = `${a.name} (${a.address})`;
          if (a.address === net.activeIp) opt.selected = true;
          els.adapterSelect.append(opt);
        }
      } else {
        els.adapterBlock.hidden = true;
      }
    } else {
      els.connectReady.hidden = true;
      els.connectLocked.hidden = false;
      els.qrContainer.replaceChildren();
      els.phoneUrlInput.value = '';

      if (hasAny) {
        els.connectLockedTitle.textContent = 'Stream paused';
        els.connectLockedDesc.textContent = 'Click Go Live to publish your files and reveal the Phone URL and QR code.';
        els.resumeFromCardBtn.hidden = false;
      } else {
        els.connectLockedTitle.textContent = 'Waiting for media';
        els.connectLockedDesc.textContent = 'Select at least one video or audio file to generate your Phone URL and QR code.';
        els.resumeFromCardBtn.hidden = true;
      }
    }

    // PIN state
    els.pinToggle.checked = state.pinEnabled;
    els.pinCodeRow.hidden = !state.pinEnabled;
    if (document.activeElement !== els.pinInput) {
      els.pinInput.value = state.pin;
    }
  }

  function updateSelectionUi() {
    const count = selectedPaths.size;
    els.addSelectedBtn.disabled = isRendering || count === 0;
    els.addSelectedBtn.textContent = `Share Selected (${count})`;
  }

  function renderExplorer() {
    if (!currentListing) return;
    els.pathInput.value = currentListing.currentPath;
    els.upDirBtn.disabled = !currentListing.parentPath;
    const filter = els.explorerFilter.value.trim().toLowerCase();

    const folders = currentListing.folders.filter((f) => !filter || f.name.toLowerCase().includes(filter));
    const files = currentListing.files.filter((f) => !filter || f.name.toLowerCase().includes(filter));

    els.explorerList.replaceChildren();

    if (folders.length === 0 && files.length === 0) {
      els.explorerStatus.hidden = false;
      els.explorerStatus.textContent = 'No folders or media files here.';
      return;
    }

    els.explorerStatus.hidden = true;

    for (const folder of folders) {
      const li = document.createElement('li');
      li.className = 'explorer-item';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'explorer-folder-btn';
      btn.append(createSvgIcon('folder'));
      const span = document.createElement('span');
      span.className = 'explorer-name';
      span.textContent = folder.name;
      btn.append(span);
      btn.addEventListener('click', () => loadDirectory(folder.path));
      li.append(btn);
      els.explorerList.append(li);
    }

    for (const file of files) {
      const li = document.createElement('li');
      li.className = 'explorer-item';

      const label = document.createElement('label');
      label.className = 'explorer-file-label';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selectedPaths.has(file.path);
      cb.addEventListener('change', () => {
        if (cb.checked) selectedPaths.add(file.path);
        else selectedPaths.delete(file.path);
        updateSelectionUi();
      });

      const icon = createSvgIcon(file.kind);
      const nameSpan = document.createElement('span');
      nameSpan.className = 'explorer-name';
      nameSpan.textContent = file.name;

      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'explorer-size tabular';
      sizeSpan.textContent = formatBytes(file.size);

      label.append(cb, icon, nameSpan, sizeSpan);
      li.append(label);
      els.explorerList.append(li);
    }
  }

  async function loadDirectory(dirPath) {
    try {
      const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      const listing = await api(`/api/host/browse${q}`);
      currentListing = listing;
      selectedPaths.clear();
      updateSelectionUi();
      renderExplorer();
    } catch (err) {
      showToast(err.message);
    }
  }

  async function loadRoots() {
    try {
      const roots = await api('/api/host/roots');
      els.quickRoots.replaceChildren();
      const all = [...roots.quick, ...roots.drives];
      for (const r of all) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'root-btn';
        btn.textContent = r.name;
        btn.addEventListener('click', () => loadDirectory(r.path));
        els.quickRoots.append(btn);
      }
      const initialDir = roots.quick.find((q) => q.name === 'Videos')?.path || roots.quick[0]?.path || '';
      await loadDirectory(initialDir);
      rootsLoaded = true;
    } catch (err) {
      showToast(err.message);
    }
  }

  els.folderDisclosure.addEventListener('toggle', () => {
    if (els.folderDisclosure.open && !rootsLoaded) {
      loadRoots();
    }
  });

  async function goLiveAll() {
    try {
      if (currentState && currentState.stats.enabledCount === 0 && currentState.stats.totalCount > 0) {
        await api('/api/host/items/bulk', { method: 'POST', body: JSON.stringify({ action: 'enableAll' }) });
      }
      const next = await api('/api/host/live', {
        method: 'POST',
        body: JSON.stringify({ live: true }),
      });
      renderState(next);
    } catch (err) {
      showToast(err.message);
    }
  }

  els.toggleLiveBtn.addEventListener('click', async () => {
    if (!currentState) return;
    if (currentState.ready) {
      const next = await api('/api/host/live', { method: 'POST', body: JSON.stringify({ live: false }) });
      renderState(next);
    } else {
      await goLiveAll();
    }
  });
  els.resumeFromCardBtn.addEventListener('click', goLiveAll);

  els.pickFilesBtn.addEventListener('click', async () => {
    setRenderBusy(true, 'Select files in Windows dialog...');
    try {
      const res = await api('/api/host/pick-files', { method: 'POST', body: '{}' });
      if (res.state) renderState(res.state);
      if (res.addedCount > 0) {
        if (!res.state.live) await goLiveAll();
        showToast(`${res.addedCount} file${res.addedCount > 1 ? 's' : ''} ready on phone`);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      setRenderBusy(false);
    }
  });

  els.pickFolderBtn.addEventListener('click', async () => {
    setRenderBusy(true, 'Adding folder media...');
    try {
      const res = await api('/api/host/pick-folder', { method: 'POST', body: '{}' });
      if (res.folderPath) {
        const added = await api('/api/host/items', {
          method: 'POST',
          body: JSON.stringify({ folderPath: res.folderPath }),
        });
        if (added.state) renderState(added.state);
        showToast(
          added.addedCount > 0
            ? `${added.addedCount} file${added.addedCount > 1 ? 's' : ''} ready on phone`
            : 'No media files found in that folder'
        );
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      setRenderBusy(false);
    }
  });

  els.clearAllBtn.addEventListener('click', async () => {
    try {
      const next = await api('/api/host/items', { method: 'DELETE' });
      renderState(next);
      showToast('Cleared');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.upDirBtn.addEventListener('click', () => {
    if (currentListing?.parentPath) loadDirectory(currentListing.parentPath);
  });

  els.goPathBtn.addEventListener('click', () => loadDirectory(els.pathInput.value.trim()));
  els.pathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') loadDirectory(els.pathInput.value.trim());
  });
  els.explorerFilter.addEventListener('input', renderExplorer);

  els.selectAllVisibleBtn.addEventListener('click', () => {
    if (!currentListing) return;
    const filter = els.explorerFilter.value.trim().toLowerCase();
    const visibleFiles = currentListing.files.filter((f) => !filter || f.name.toLowerCase().includes(filter));
    const allSelected = visibleFiles.length > 0 && visibleFiles.every((f) => selectedPaths.has(f.path));
    for (const f of visibleFiles) {
      if (allSelected) selectedPaths.delete(f.path);
      else selectedPaths.add(f.path);
    }
    updateSelectionUi();
    renderExplorer();
  });

  els.addSelectedBtn.addEventListener('click', async () => {
    if (selectedPaths.size === 0) return;
    setRenderBusy(true, 'Preparing selected files...');
    try {
      const res = await api('/api/host/items', {
        method: 'POST',
        body: JSON.stringify({ paths: Array.from(selectedPaths) }),
      });
      if (res.state) renderState(res.state);
      selectedPaths.clear();
      updateSelectionUi();
      renderExplorer();
      showToast(`${res.addedCount} file${res.addedCount === 1 ? '' : 's'} ready on phone`);
    } catch (err) {
      showToast(err.message);
    } finally {
      setRenderBusy(false);
    }
  });

  els.copyUrlBtn.addEventListener('click', () => copyText(els.phoneUrlInput.value, 'Phone URL'));
  els.copyItemDirectBtn.addEventListener('click', () => copyText(els.itemDirectUrl.value, 'Direct link'));

  els.adapterSelect.addEventListener('change', async () => {
    try {
      const next = await api('/api/host/settings', {
        method: 'POST',
        body: JSON.stringify({ selectedIp: els.adapterSelect.value }),
      });
      renderState(next);
    } catch (err) {
      showToast(err.message);
    }
  });

  els.pinToggle.addEventListener('change', async () => {
    try {
      const next = await api('/api/host/settings', {
        method: 'POST',
        body: JSON.stringify({ pinEnabled: els.pinToggle.checked }),
      });
      renderState(next);
    } catch (err) {
      showToast(err.message);
    }
  });

  els.savePinBtn.addEventListener('click', async () => {
    const pin = els.pinInput.value.trim();
    if (!/^\d{4}$/.test(pin)) {
      showToast('PIN must be 4 digits');
      return;
    }
    try {
      const next = await api('/api/host/settings', {
        method: 'POST',
        body: JSON.stringify({ pin }),
      });
      renderState(next);
      showToast('PIN saved');
    } catch (err) {
      showToast(err.message);
    }
  });

  els.helpBtn.addEventListener('click', () => els.helpDialog.showModal());

  function enableDialogLightDismissFallback(dialog) {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    });
  }
  enableDialogLightDismissFallback(els.helpDialog);
  enableDialogLightDismissFallback(els.itemQrDialog);

  function connectHostEvents() {
    const es = new EventSource('/api/host/events');
    es.onmessage = (event) => {
      try {
        renderState(JSON.parse(event.data));
      } catch {
        // Ignore parse error
      }
    };
    es.onerror = () => {
      es.close();
      setTimeout(connectHostEvents, 3000);
    };
  }

  connectHostEvents();
})();
