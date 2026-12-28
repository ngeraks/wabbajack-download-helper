const MAX_CONCURRENT = 5;
const MIN_SPEED_BYTES = 10;
const STALL_INTERVAL_MS = 15000;
const MAX_RESUME_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 2000;
const TAB_FEED_INTERVAL_MS = 2000;

const NEXUS_SLUGS = {
  SkyrimSpecialEdition: 'skyrimspecialedition',
  Skyrim: 'skyrim',
  SkyrimVR: 'skyrimvr',
  Fallout4: 'fallout4',
  Fallout4VR: 'fallout4vr',
  FalloutNewVegas: 'newvegas',
  Fallout3: 'fallout3',
  Oblivion: 'oblivion',
  Morrowind: 'morrowind',
  Starfield: 'starfield',
  Cyberpunk2077: 'cyberpunk2077',
  Witcher3: 'witcher3',
  BaldursGate3: 'baldursgate3',
  StardewValley: 'stardewvalley'
};

const state = {
  downloads: new Map(),      // id -> { bytes, time, speed, lastAction, stalledSince, retries }
  busy: new Set(),
  dismissed: new Set(),
  pageUrls: {},
  openedTabs: new Map(),     // tabId -> { url, openedAt } for auto-closing triggered queue tabs
  cooldownUntil: 0,
  updatePending: false,
  ignoreFolderWarn: false,
  warnAfterTs: 0,

  // Multi-profile persisted state
  activeProfile: '',
  profiles: {},              // profileName -> { mods, folderFiles, folderName, folderScannedAt }
  historyFiles: new Set(),
  queue: [],
  lastFeedTs: 0
};

// ==========================================
// 1. UTILITIES & PROFILE HELPERS
// ==========================================
const $ = (id) => document.getElementById(id);
const baseName = (path) => (path || '').split(/[/\\]/).pop() || '';
const parentDirName = (path) => {
  const parts = (path || '').replace(/\\/g, '/').split('/');
  parts.pop();
  return (parts.pop() || '').toLowerCase();
};
const normalize = (name) =>
  (name || '')
    .replace(/\.(crdownload|7z|zip|rar|exe|esp|esm|esl|bsa|ba2)$/gi, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

const extractNums = (name) => (name || '').replace(/\.crdownload$/i, '').match(/\d+/g) || [];

function currentProfile() {
  if (!state.activeProfile || !state.profiles[state.activeProfile]) {
    return { mods: [], folderFiles: new Set(), folderName: '', folderScannedAt: 0 };
  }
  return state.profiles[state.activeProfile];
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / (1024 ** i);
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.ceil(seconds)}s ETA`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ETA`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ETA`;
}

function buildNexusUrl(game, modId, fileId) {
  const slug = NEXUS_SLUGS[game] || String(game || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return slug && modId && fileId
    ? ['https://nexusmods.com', slug, 'mods', modId].join('/') + `?tab=files&file_id=${fileId}#autodownload=1`
    : '';
}

function toNexusFilesUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes('nexusmods.com') && /\/mods\/\d+/.test(u.pathname)) {
      const fid = u.searchParams.get('file_id');
      return `${u.origin}${u.pathname}?tab=files${fid ? `&file_id=${fid}#autodownload=1` : ''}`;
    }
  } catch {}
  return rawUrl;
}

function isModInSet(mod, fileSet) {
  if (!fileSet || !fileSet.size) return false;
  const targetNorm = normalize(mod.name);
  const targetId = mod.modId ? String(mod.modId) : '';

  for (const fn of fileSet) {
    if (fn === mod.name.toLowerCase() || normalize(fn) === targetNorm) return true;
    if (targetId && extractNums(fn).includes(targetId)) return true;
  }
  return false;
}

// ==========================================
// 2. PERSISTENCE & ZIP64 WABBAJACK PARSER
// ==========================================
function saveState() {
  const serializedProfiles = {};
  for (const [name, p] of Object.entries(state.profiles)) {
    serializedProfiles[name] = {
      mods: p.mods,
      folderFiles: [...p.folderFiles],
      folderName: p.folderName,
      folderScannedAt: p.folderScannedAt
    };
  }
  chrome.storage.local.set({
    wjProfilesState: {
      activeProfile: state.activeProfile,
      profiles: serializedProfiles,
      historyFiles: [...state.historyFiles],
      queue: state.queue
    }
  });
}

function loadState(cb) {
  chrome.storage.local.get(['pageUrls', 'wjProfilesState', 'wjState'], (data) => {
    state.pageUrls = data.pageUrls || {};

    if (data.wjProfilesState) {
      const ps = data.wjProfilesState;
      state.activeProfile = ps.activeProfile || '';
      state.historyFiles = new Set(ps.historyFiles || []);
      state.queue = ps.queue || [];
      state.profiles = {};

      for (const [name, p] of Object.entries(ps.profiles || {})) {
        state.profiles[name] = {
          mods: p.mods || [],
          folderFiles: new Set(p.folderFiles || []),
          folderName: p.folderName || '',
          folderScannedAt: p.folderScannedAt || 0
        };
      }
    } else if (data.wjState && data.wjState.modlistName) {
      // Migrate single-profile storage seamlessly
      const old = data.wjState;
      state.activeProfile = old.modlistName;
      state.historyFiles = new Set(old.historyFiles || []);
      state.queue = old.queue || [];
      state.profiles[old.modlistName] = {
        mods: old.mods || [],
        folderFiles: new Set(old.folderFiles || []),
        folderName: old.folderName || '',
        folderScannedAt: old.folderScannedAt || 0
      };
      saveState();
    }

    // Repair any stored {slug} URLs across all profiles
    let fixed = false;
    for (const p of Object.values(state.profiles)) {
      p.mods.forEach((m) => {
        if (m.isNexus && m.modId && m.fileId && (!m.url || m.url.includes('{slug}'))) {
          m.url = buildNexusUrl(m.game, m.modId, m.fileId);
          fixed = true;
        }
      });
    }
    if (fixed) saveState();
    cb();
  });
}

async function parseWabbajackFile(file, onStatus) {
  const tailSize = Math.min(file.size, 4 * 1024 * 1024);
  const tailBuf = await file.slice(file.size - tailSize, file.size).arrayBuffer();
  const view = new DataView(tailBuf);

  let eocd = -1;
  for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error('ZIP directory not found.');

  let cdSize = view.getUint32(eocd + 12, true);
  let cdOffset = view.getUint32(eocd + 16, true);

  if (eocd >= 20 && view.getUint32(eocd - 20, true) === 0x07064b50) {
    const z64Off = Number(view.getBigUint64(eocd - 12, true));
    const z64 = new DataView(await file.slice(z64Off, z64Off + 56).arrayBuffer());
    if (z64.getUint32(0, true) === 0x06064b50) {
      cdSize = Number(z64.getBigUint64(40, true));
      cdOffset = Number(z64.getBigUint64(48, true));
    }
  }

  onStatus('Scanning ZIP directory...');
  const cdBuf = await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cd = new DataView(cdBuf);
  const decoder = new TextDecoder();

  let pos = 0;
  let entry = null;

  while (pos + 46 <= cdBuf.byteLength && cd.getUint32(pos, true) === 0x02014b50) {
    const method = cd.getUint16(pos + 10, true);
    let compSize = cd.getUint32(pos + 20, true);
    let uncompSize = cd.getUint32(pos + 24, true);
    const nameLen = cd.getUint16(pos + 28, true);
    const extraLen = cd.getUint16(pos + 30, true);
    const commentLen = cd.getUint16(pos + 32, true);
    let localOff = cd.getUint32(pos + 42, true);

    const name = decoder.decode(new Uint8Array(cdBuf, pos + 46, nameLen)).replace(/\\/g, '/').split('/').pop().toLowerCase();
    if (name === 'modlist' || name === 'modlist.json') {
      let ex = pos + 46 + nameLen;
      const exEnd = ex + extraLen;
      while (ex + 4 <= exEnd) {
        const id = cd.getUint16(ex, true);
        const sz = cd.getUint16(ex + 2, true);
        if (id === 0x0001) {
          let off = ex + 4;
          if (uncompSize === 0xffffffff) { off += 8; }
          if (compSize === 0xffffffff) { compSize = Number(cd.getBigUint64(off, true)); off += 8; }
          if (localOff === 0xffffffff) { localOff = Number(cd.getBigUint64(off, true)); }
          break;
        }
        ex += 4 + sz;
      }
      entry = { method, compSize, localOff };
      break;
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  if (!entry) throw new Error('Modlist manifest not found in archive.');

  onStatus(`Decompressing modlist (${formatBytes(entry.compSize)})...`);
  const localHdr = new DataView(await file.slice(entry.localOff, entry.localOff + 30).arrayBuffer());
  const dataStart = entry.localOff + 30 + localHdr.getUint16(26, true) + localHdr.getUint16(28, true);
  const slice = file.slice(dataStart, dataStart + entry.compSize);

  const jsonText = entry.method === 0
    ? await slice.text()
    : await new Response(slice.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();

  onStatus('Parsing modlist JSON...');
  const parsed = JSON.parse(jsonText);

  return {
    modlistTitle: parsed.Name || file.name,
    mods: (parsed.Archives || []).map((arch) => {
      const s = arch.State || {};
      const isNexus = String(s.$type || '').includes('NexusDownloader') && s.ModID && s.FileID;
      const url = isNexus ? buildNexusUrl(s.GameName, s.ModID, s.FileID) : (s.Uri || s.Url || s.URL || '');
      return {
        name: arch.Name || 'Unknown Archive',
        size: arch.Size || 0,
        modId: s.ModID || null,
        fileId: s.FileID || null,
        game: s.GameName || '',
        url,
        isNexus: Boolean(isNexus && url)
      };
    })
  };
}

// ==========================================
// 3. DOWNLOAD ACTIONS & QUEUE CONTROL
// ==========================================
function scheduleUpdate() {
  if (state.updatePending) return;
  state.updatePending = true;
  setTimeout(() => { state.updatePending = false; render(); }, 250);
}

function setDownloadPaused(id, pause) {
  if (state.busy.has(id)) return;
  state.busy.add(id);
  const fn = pause ? chrome.downloads.pause : chrome.downloads.resume;
  fn(id, () => {
    const info = state.downloads.get(id);
    if (!pause && info) { info.lastAction = Date.now(); info.stalledSince = null; }
    state.busy.delete(id);
  });
}

function recoverStalled(item, info) {
  if (state.busy.has(item.id)) return;
  if ((item.state === 'interrupted' && !item.canResume) || info.retries >= MAX_RESUME_ATTEMPTS) {
    info.retries = MAX_RESUME_ATTEMPTS;
    return;
  }

  state.busy.add(item.id);
  info.retries++;

  const resume = () => {
    chrome.downloads.resume(item.id, () => {
      if (chrome.runtime.lastError) info.retries = MAX_RESUME_ATTEMPTS;
      info.lastAction = Date.now();
      info.stalledSince = null;
      state.busy.delete(item.id);
    });
  };

  item.state === 'interrupted' ? resume() : chrome.downloads.pause(item.id, () => setTimeout(resume, 500));
}

function removeDownload(id, pageUrl, filename) {
  state.dismissed.add(id);
  state.downloads.delete(id);

  if (filename) {
    const lower = filename.toLowerCase();
    const prof = currentProfile();
    const c1 = state.historyFiles.delete(lower);
    const c2 = prof.folderFiles.delete(lower);
    if (c1 || c2) saveState();
  }
  if (state.pageUrls[id]) {
    delete state.pageUrls[id];
    chrome.storage.local.set({ pageUrls: state.pageUrls });
  }
  if (pageUrl?.startsWith('http')) chrome.history.deleteUrl({ url: pageUrl });

  chrome.downloads.cancel(id, () => chrome.downloads.erase({ id }, render));
}

function retryFailedDownload(id, targetUrl) {
  state.cooldownUntil = Date.now() + 10000;
  state.downloads.forEach((d) => { d.stalledSince = null; d.lastAction = Date.now(); });
  state.dismissed.add(id);

  chrome.tabs.create({ url: toNexusFilesUrl(targetUrl), active: true }, (tab) => {
    if (tab?.id) state.openedTabs.set(tab.id, { url: targetUrl, openedAt: Date.now() });
    chrome.downloads.cancel(id, () => {
      chrome.downloads.erase({ id });
      state.downloads.delete(id);
    });
  });
}

function openBraveSettings() {
  state.warnAfterTs = Date.now();
  state.ignoreFolderWarn = false;
  $('folderWarningBanner').style.display = 'none';
  chrome.tabs.create({ url: 'brave://settings/downloads', active: true });
}

// ==========================================
// 4. UI RENDERING
// ==========================================
function renderRow({ className = '', pct = 0, index, name, tags = '', status = '', speed = '', size = '', pctText = '', closeBtn = false, dataset = '' }) {
  return `
    <div class="row ${className}" ${dataset}>
      ${pct > 0 ? `<div class="fill" style="width:${pct}%"></div>` : ''}
      <div class="row-left">
        <span class="row-index">${index}</span>
        <span class="row-name" title="${name}">${name}</span>
        ${tags}
      </div>
      <div class="row-right">
        ${status}
        ${speed ? `<span class="row-speed">${speed}</span>` : ''}
        <span class="row-size">${size}</span>
        <span class="row-percent">${pctText}</span>
        ${closeBtn ? '<button class="close-btn" title="Remove download">×</button>' : ''}
      </div>
    </div>`;
}

function updateProfileDropdown() {
  const sel = $('profileSelect');
  const names = Object.keys(state.profiles);
  if (names.length > 0) {
    sel.style.display = 'inline-block';
    sel.innerHTML = names.map((n) => `<option value="${n}" ${n === state.activeProfile ? 'selected' : ''}>${n}</option>`).join('');
  } else {
    sel.style.display = 'none';
    sel.innerHTML = '';
  }
}

function render() {
  const now = Date.now();
  const inCooldown = now < state.cooldownUntil;
  const prof = currentProfile();

  updateProfileDropdown();

  chrome.downloads.search({ limit: 0 }, (allItems = []) => {
    $('stopQueueBtn').style.display = state.queue.length ? 'inline-block' : 'none';

    $('selectFolderBtn').textContent = prof.folderName
      ? `Folder: ${prof.folderName} (${prof.folderFiles.size} files${prof.folderScannedAt ? ' @ ' + new Date(prof.folderScannedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''})`
      : 'Select Downloads Folder';

    // Folder mismatch banner check
    const banner = $('folderWarningBanner');
    if (!state.ignoreFolderWarn) {
      const recent = allItems
        .filter((i) => i.filename && (i.state === 'in_progress' || i.state === 'complete') && Date.parse(i.startTime || 0) >= state.warnAfterTs)
        .sort((a, b) => b.id - a.id)[0];

      if (recent) {
        const parts = recent.filename.replace(/\\/g, '/').split('/');
        parts.pop();
        const dir = parts.join('\\');
        const parent = (parts.pop() || '').toLowerCase();
        const isDefaultWin = /^[a-z]:\\users\\[^\\]+\\downloads$/i.test(dir);
        const mismatch = prof.folderName && parent !== prof.folderName.toLowerCase();

        if (mismatch || (prof.mods.length && isDefaultWin)) {
          $('folderWarningText').textContent = `⚠️ Brave is saving to "${dir}" instead of ${prof.folderName ? `"${prof.folderName}"` : 'your modlist'} folder!`;
          banner.style.display = 'flex';
        } else {
          banner.style.display = 'none';
        }
      } else {
        banner.style.display = 'none';
      }
    }

    // Track completed history & auto-add to [In Folder] when destination matches selected folder
    let stateDirty = false;
    allItems.forEach((i) => {
      if (i.state === 'complete' && i.filename) {
        const fn = baseName(i.filename).toLowerCase();
        if (fn && !state.historyFiles.has(fn)) {
          state.historyFiles.add(fn);
          stateDirty = true;
        }
        if (fn && prof.folderName && parentDirName(i.filename) === prof.folderName.toLowerCase() && !prof.folderFiles.has(fn)) {
          prof.folderFiles.add(fn);
          prof.folderScannedAt = now;
          stateDirty = true;
        }
      }
    });
    if (stateDirty) saveState();

    // Filter active & recoverable downloads
    const activeItems = allItems
      .filter((i) => {
        if (i.state === 'in_progress') { state.dismissed.delete(i.id); return true; }
        if (state.dismissed.has(i.id) || i.error === 'USER_CANCELED') return false;
        return i.state === 'interrupted' && (i.canResume || state.downloads.has(i.id));
      })
      .sort((a, b) => a.id - b.id);

    // Feed next queued Wabbajack URL if slots available
    const runningNow = activeItems.filter((i) => i.state === 'in_progress' && !i.paused).length;
    if (state.queue.length && runningNow < MAX_CONCURRENT && (now - state.lastFeedTs) >= TAB_FEED_INTERVAL_MS) {
      const nextUrl = state.queue.shift();
      state.lastFeedTs = now;
      state.cooldownUntil = now + 8000;
      saveState();
      chrome.tabs.create({ url: nextUrl, active: true }, (tab) => {
        if (tab?.id) state.openedTabs.set(tab.id, { url: nextUrl, openedAt: now });
      });
    }

    // Enforce MAX_CONCURRENT limit
    const eligible = activeItems.filter((i) => !(i.state === 'interrupted' && !i.canResume) && (state.downloads.get(i.id)?.retries || 0) < MAX_RESUME_ATTEMPTS);
    const running = eligible.filter((i) => i.state === 'in_progress' && !i.paused);

    if (running.length > MAX_CONCURRENT) running.slice(MAX_CONCURRENT).forEach((i) => setDownloadPaused(i.id, true));
    if (running.length < MAX_CONCURRENT) {
      let slots = MAX_CONCURRENT - running.length;
      for (const i of eligible) {
        if (slots <= 0) break;
        if (i.state === 'in_progress' && i.paused && !state.busy.has(i.id)) { setDownloadPaused(i.id, false); slots--; }
      }
    }

    // Compute speeds & stall status
    let totalSpeed = 0;
    let activeCount = 0;
    let queuedCount = 0;
    const activeByNorm = new Map();
    const activeById = new Map();
    const activeByFileId = new Map();

    activeItems.forEach((item) => {
      const fn = baseName(item.filename);
      if (fn) {
        activeByNorm.set(normalize(fn), item);
        extractNums(fn).forEach((n) => { if (!activeById.has(n)) activeById.set(n, item); });
      }
      const fid = (state.pageUrls[item.id] || item.referrer || '').match(/[?&]file_id=(\d+)/)?.[1];
      if (fid && !activeByFileId.has(fid)) activeByFileId.set(fid, item);

      let d = state.downloads.get(item.id);
      if (!d) {
        d = { bytes: item.bytesReceived, time: now, speed: 0, lastAction: now, stalledSince: null, retries: 0 };
        state.downloads.set(item.id, d);
      } else if ((now - d.time) >= 1000) {
        d.speed = Math.max(0, item.bytesReceived - d.bytes) / ((now - d.time) / 1000);
        d.bytes = item.bytesReceived;
        d.time = now;
      }

      if (item.state === 'interrupted' && !item.canResume) d.retries = MAX_RESUME_ATTEMPTS;
      if (!item.paused && item.state === 'in_progress' && d.speed >= MIN_SPEED_BYTES) d.retries = 0;

      const moving = item.state === 'in_progress' && !item.paused && d.speed >= MIN_SPEED_BYTES;
      const failed = !moving && d.retries >= MAX_RESUME_ATTEMPTS;
      const queued = item.state === 'in_progress' && item.paused && !failed;

      if (queued) { queuedCount++; d.stalledSince = null; }
      else if (!failed) activeCount++;

      const canAct = !queued && !failed && !state.busy.has(item.id) && !inCooldown && (now - d.lastAction) >= STALL_INTERVAL_MS;
      if (canAct && item.state === 'interrupted') recoverStalled(item, d);
      else if (canAct && d.speed < MIN_SPEED_BYTES) {
        d.stalledSince = d.stalledSince || now;
        if ((now - d.stalledSince) >= STALL_INTERVAL_MS) recoverStalled(item, d);
      } else if (!inCooldown) d.stalledSince = null;

      totalSpeed += d.speed;
    });

    // Match active downloads to Wabbajack entries
    const modByItem = new Map();
    const idxByItem = new Map();
    const matchByIdx = new Map();

    prof.mods.forEach((mod, idx) => {
      const match =
        (mod.fileId && activeByFileId.get(String(mod.fileId))) ||
        activeByNorm.get(normalize(mod.name)) ||
        (mod.modId && activeById.get(String(mod.modId))) ||
        null;

      if (match && !modByItem.has(match.id)) {
        modByItem.set(match.id, mod);
        idxByItem.set(match.id, `#${idx + 1}`);
        matchByIdx.set(idx, match);
      }
    });

    // 1. Render Live Downloads Box
    const liveBox = $('liveBox');
    if (activeItems.length) {
      liveBox.classList.add('has-items');
      const liveRows = activeItems.map((item) => {
        const mod = modByItem.get(item.id);
        const d = state.downloads.get(item.id);
        const total = item.totalBytes > 0 ? item.totalBytes : (mod?.size || 0);
        const pct = total > 0 ? Math.min(100, Math.round((item.bytesReceived / total) * 100)) : 0;

        const moving = item.state === 'in_progress' && !item.paused && d.speed >= MIN_SPEED_BYTES;
        const failed = !moving && d.retries >= MAX_RESUME_ATTEMPTS;
        const queued = item.state === 'in_progress' && item.paused && !failed;

        let cls = '', status = 'Downloading', spd = `${formatBytes(d.speed)}/s`;
        if (failed) { cls = 'failed'; status = item.error ? `[FAILED: ${item.error}]` : '[FAILED — Click to Retry]'; spd = '0 B/s'; }
        else if (queued) { cls = 'queued'; status = '[Queued]'; spd = '—'; }
        else if (d.stalledSince) { cls = 'stalled'; status = '[Stalled]'; }
        else if (d.retries > 0) status = `[Retry ${d.retries}/${MAX_RESUME_ATTEMPTS}]`;

        const pageUrl = state.pageUrls[item.id] || mod?.url || item.referrer || '';
        const rawFn = baseName(item.filename) || mod?.name || '';

        return renderRow({
          className: cls,
          pct,
          index: idxByItem.get(item.id) || 'LIVE',
          name: mod?.name || rawFn || 'Downloading...',
          status: `<span class="row-status">${status}</span>`,
          speed: spd,
          size: total > 0 ? `${formatBytes(item.bytesReceived)} / ${formatBytes(total)}` : formatBytes(item.bytesReceived),
          pctText: total > 0 ? `${pct}%` : '...',
          closeBtn: failed,
          dataset: `data-id="${item.id}" data-page-url="${pageUrl}" data-filename="${rawFn}"`
        });
      }).join('');

      liveBox.innerHTML = `<div class="live-header"><span>LIVE DOWNLOADS (${activeItems.length})</span><span>${formatBytes(totalSpeed)}/s</span></div>${liveRows}`;
    } else {
      liveBox.classList.remove('has-items');
      liveBox.innerHTML = '';
    }

    // 2. Render Main Modlist (Excluding Included/Manual items from missing counts)
    let totalExpected = 0, totalReceived = 0, satisfiedCount = 0;
    const query = $('modSearchInput').value.trim().toLowerCase();
    const filter = $('statusFilterSelect').value;
    const rows = [];

    prof.mods.forEach((mod, idx) => {
      const match = matchByIdx.get(idx);
      const inFolder = isModInSet(mod, prof.folderFiles);
      const inHistory = isModInSet(mod, state.historyFiles);
      const isManual = !mod.isNexus;
      const isIncludedOnly = isManual && !mod.url;

      // Count non-downloadable Included items as satisfied so progress reaches 100% cleanly
      if (!isIncludedOnly) {
        totalExpected += mod.size || 0;
        if (match) {
          const total = match.totalBytes > 0 ? match.totalBytes : (mod.size || 0);
          totalReceived += Math.min(match.bytesReceived, total || match.bytesReceived);
        } else if (inFolder) {
          satisfiedCount++;
          totalReceived += mod.size || 0;
        }
      } else {
        satisfiedCount++;
      }

      if (query && !mod.name.toLowerCase().includes(query)) return;

      const tags = `${isManual ? '<span class="tag-manual">Manual</span>' : ''}${inHistory ? '<span class="tag-history">[In History]</span>' : ''}`;

      if (match) {
        const d = state.downloads.get(match.id);
        const total = match.totalBytes > 0 ? match.totalBytes : (mod.size || 0);
        const pct = total > 0 ? Math.min(100, Math.round((match.bytesReceived / total) * 100)) : 0;

        const moving = match.state === 'in_progress' && !match.paused && d.speed >= MIN_SPEED_BYTES;
        const failed = !moving && d.retries >= MAX_RESUME_ATTEMPTS;
        const queued = match.state === 'in_progress' && match.paused && !failed;

        if (filter === 'done' || filter === 'history_only' || (filter === 'failed' && !failed) || (filter === 'manual' && !isManual)) return;

        rows.push(renderRow({
          className: failed ? 'failed' : (queued ? 'queued' : 'in-live'),
          pct,
          index: `#${idx + 1}`,
          name: mod.name,
          tags,
          status: `<span class="row-badge-live">${failed ? '[Failed — See Top]' : (queued ? '[Queued]' : `[Downloading... ${pct}%]`)}</span>`,
          size: formatBytes(mod.size),
          pctText: `${pct}%`
        }));
      } else if (inFolder || isIncludedOnly) {
        if (filter === 'incomplete' || filter === 'history_only' || filter === 'active' || filter === 'failed' || (filter === 'manual' && !isManual)) return;

        rows.push(renderRow({
          className: 'done',
          pct: 100,
          index: `#${idx + 1}`,
          name: mod.name,
          tags,
          status: inFolder ? '<span class="tag-folder">[In Folder]</span>' : '<span class="row-status">Included</span>',
          size: formatBytes(mod.size),
          pctText: '100%'
        }));
      } else {
        if (filter === 'done' || filter === 'active' || filter === 'failed' || (filter === 'history_only' && !inHistory) || (filter === 'manual' && !isManual)) return;

        const canAutoDownload = mod.isNexus && mod.url;

        rows.push(renderRow({
          className: canAutoDownload ? 'pending' : '',
          index: `#${idx + 1}`,
          name: mod.name,
          tags,
          status: canAutoDownload
            ? '<button class="row-action-btn">Download</button>'
            : '<span class="row-status">Included</span>',
          size: formatBytes(mod.size),
          pctText: '0%',
          dataset: canAutoDownload ? `data-mod-url="${mod.url}"` : ''
        }));
      }
    });

    // Update Topbar Summary with Live ETA
    const overallPct = totalExpected > 0 ? Math.round((totalReceived / totalExpected) * 100) : 0;
    const remainingBytes = Math.max(0, totalExpected - totalReceived);
    const etaStr = (totalSpeed > 0 && remainingBytes > 0) ? formatEta(remainingBytes / totalSpeed) : '';

    $('topbarTitle').textContent = prof.mods.length
      ? `${state.activeProfile} — ${overallPct}% (${satisfiedCount}/${prof.mods.length} Ready) • ${formatBytes(totalSpeed)}/s`
      : `Active Downloads (${activeItems.length}) • ${formatBytes(totalSpeed)}/s`;

    const subParts = [
      totalExpected > 0 ? `${formatBytes(totalReceived)} / ${formatBytes(totalExpected)}` : '',
      etaStr,
      queuedCount > 0 ? `${activeCount} Active, ${queuedCount} Queued` : '',
      state.queue.length > 0 ? `List Queue: ${state.queue.length} left` : ''
    ].filter(Boolean);
    $('topbarSub').textContent = subParts.join(' • ') || 'Load a .wabbajack file or select your target downloads folder';

    const listEl = $('list');
    if (!prof.mods.length) {
      listEl.innerHTML = `<div class="empty"><div>No .wabbajack modlist loaded yet.</div><div style="display:flex;gap:8px;"><label for="wabbajackInput" class="btn">Load .wabbajack</label><label for="folderInput" class="btn">Select Downloads Folder</label></div></div>`;
    } else if (!rows.length) {
      listEl.innerHTML = `<div class="empty"><div>No mods match the current filter ("${filter}").</div></div>`;
    } else {
      listEl.innerHTML = rows.join('');
    }
  });
}

// ==========================================
// 5. EVENT LISTENERS & INIT
// ==========================================
function onGridClick(e) {
  const row = e.target.closest('.row');
  if (!row) return;

  if (e.target.closest('.close-btn')) {
    e.stopPropagation();
    removeDownload(Number(row.dataset.id), row.dataset.pageUrl, row.dataset.filename);
  } else if (row.classList.contains('failed')) {
    const id = Number(row.dataset.id);
    if (row.dataset.pageUrl?.startsWith('http')) retryFailedDownload(id, row.dataset.pageUrl);
    else {
      const modId = extractNums(row.dataset.filename)[0];
      chrome.history.search({ text: modId ? `/mods/${modId}` : row.dataset.filename.split(/[-_.\s]/)[0], maxResults: 30, startTime: 0 }, (res = []) => {
        const hit = res.find((r) => r.url?.includes('nexusmods.com') && r.url.includes('file_id=')) || res.find((r) => r.url?.includes('nexusmods.com'));
        hit ? retryFailedDownload(id, hit.url) : (state.downloads.get(id).retries = 0);
      });
    }
  } else if (row.classList.contains('pending') && row.dataset.modUrl?.startsWith('http')) {
    state.cooldownUntil = Date.now() + 8000;
    chrome.tabs.create({ url: row.dataset.modUrl, active: true }, (tab) => {
      if (tab?.id) state.openedTabs.set(tab.id, { url: row.dataset.modUrl, openedAt: Date.now() });
    });
  }
}

$('liveBox').addEventListener('click', onGridClick);
$('list').addEventListener('click', onGridClick);
$('topBraveSettingsBtn')?.addEventListener('click', openBraveSettings);
$('openBraveDownloadsSettingsBtn')?.addEventListener('click', openBraveSettings);
$('dismissFolderWarningBtn')?.addEventListener('click', () => { state.ignoreFolderWarn = true; $('folderWarningBanner').style.display = 'none'; });
$('modSearchInput').addEventListener('input', render);
$('statusFilterSelect').addEventListener('change', render);
$('stopQueueBtn').addEventListener('click', () => { state.queue = []; saveState(); render(); });

$('profileSelect').addEventListener('change', (e) => {
  state.activeProfile = e.target.value;
  state.queue = [];
  saveState();
  render();
});

$('deleteProfileBtn').addEventListener('click', () => {
  if (!state.activeProfile) return;
  delete state.profiles[state.activeProfile];
  const remaining = Object.keys(state.profiles);
  state.activeProfile = remaining[0] || '';
  state.queue = [];
  saveState();
  render();
});

$('folderInput').addEventListener('change', (e) => {
  const files = [...(e.target.files || [])];
  if (!files.length) return;
  const prof = currentProfile();
  prof.folderName = (files[0].webkitRelativePath || '').split('/')[0] || 'Selected Folder';
  prof.folderScannedAt = Date.now();
  prof.folderFiles = new Set(
    files
      .filter((f) => f.size > 0 && !/\.(crdownload|part|validated)$/i.test(f.name))
      .map((f) => f.name.toLowerCase())
  );
  if (!state.activeProfile) {
    state.activeProfile = 'Default List';
    state.profiles[state.activeProfile] = prof;
  }
  state.ignoreFolderWarn = false;
  saveState();
  e.target.value = '';
  render();
});

$('wabbajackInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  let banner = $('wjStatusBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'wjStatusBanner';
    banner.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:200;background:#0f1b2e;border:1px solid #325a94;color:#b0b0b0;padding:8px 16px;border-radius:4px;font-size:13px;';
    document.body.appendChild(banner);
  }
  banner.style.display = 'block';
  banner.textContent = `Parsing ${file.name} (${formatBytes(file.size)})...`;
  await new Promise((r) => setTimeout(r, 50));

  try {
    const res = await parseWabbajackFile(file, (msg) => { banner.textContent = msg; });
    const existing = state.profiles[res.modlistTitle] || { folderFiles: new Set(), folderName: '', folderScannedAt: 0 };
    state.profiles[res.modlistTitle] = {
      mods: res.mods,
      folderFiles: existing.folderFiles,
      folderName: existing.folderName,
      folderScannedAt: existing.folderScannedAt
    };
    state.activeProfile = res.modlistTitle;
    state.queue = [];
    saveState();
    render();
  } catch (err) {
    alert(`Failed to read .wabbajack file: ${err.message}`);
  } finally {
    banner.style.display = 'none';
    e.target.value = '';
  }
});

$('queueMissingBtn').addEventListener('click', () => {
  const prof = currentProfile();
  chrome.downloads.search({ limit: 0 }, (items = []) => {
    const inProg = new Set(items.filter((i) => i.state === 'in_progress').map((i) => baseName(i.filename).toLowerCase()));
    const missing = prof.mods
      .filter((m) => m.isNexus && m.url && !isModInSet(m, prof.folderFiles) && !isModInSet(m, inProg))
      .map((m) => m.url);
    if (!missing.length) return alert('All Nexus mods are already in your target folder or currently downloading!');
    state.queue = missing;
    saveState();
    render();
  });
});

// Auto-close Nexus Mods queue tabs once their download begins
chrome.downloads.onCreated.addListener((item) => {
  state.dismissed.delete(item.id);
  state.ignoreFolderWarn = false;

  const ref = item.referrer || '';
  const modId = extractNums(baseName(item.filename))[0];
  for (const [tabId, info] of state.openedTabs.entries()) {
    if ((ref && info.url.includes(ref.split('?')[0])) || (modId && info.url.includes(`/mods/${modId}`))) {
      state.openedTabs.delete(tabId);
      setTimeout(() => chrome.tabs.remove(tabId, () => { void chrome.runtime.lastError; }), 1500);
      break;
    }
  }
  scheduleUpdate();
});

chrome.downloads.onChanged.addListener((d) => {
  if (d.state?.current === 'in_progress') state.dismissed.delete(d.id);
  scheduleUpdate();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  state.openedTabs.delete(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.pageUrls) state.pageUrls = changes.pageUrls.newValue || {};
});

loadState(() => {
  render();
  setInterval(render, POLL_INTERVAL_MS);
});
