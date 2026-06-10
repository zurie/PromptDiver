// PromptDiver frontend. Edits persist to the server sidecar (.promptdiver.json).

// ── marked + hljs ───────────────────────────────────────────────────────────────
const renderer = new marked.Renderer();
renderer.code = function (code, lang) {
  const valid = lang && hljs.getLanguage(lang) ? lang : null;
  let html;
  try { html = valid ? hljs.highlight(code, { language: valid }).value : hljs.highlightAuto(code).value; }
  catch (e) { html = escHtml(code); }
  const id = 'cb' + Math.random().toString(36).slice(2, 8);
  return `<pre><div class="snippet-header"><span>${valid || ''}</span><button class="copy-code" onclick="copyCode(this,'${id}')">copy</button></div><code id="${id}" class="hljs">${html}</code></pre>`;
};
renderer.link = (href, title, text) =>
  `<a href="${href}" target="_blank" rel="noopener"${title ? ` title="${title}"` : ''}>${text}</a>`;
marked.use({ renderer, breaks: true, gfm: true });

function copyCode(btn, id) {
  const el = document.getElementById(id);
  if (!el) return;
  navigator.clipboard.writeText(el.textContent).then(() => {
    btn.textContent = 'copied!'; btn.classList.add('copied');
    setTimeout(() => { btn.textContent = 'copy'; btn.classList.remove('copied'); }, 1500);
  });
}

// ── API helper ──────────────────────────────────────────────────────────────────
async function api(path, body) {
  const opt = body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    : undefined;
  const res = await fetch(path, opt);
  return res.json();
}

// ── State ───────────────────────────────────────────────────────────────────────
let allConversations = [], filteredConversations = [], activeConvId = null, activeConv = null;
let allImages = [], filteredImages = [], imgPage = 0;
let allAudio = [], filteredAudio = [], audPage = 0;
let projects = [], allTags = [];
const PAGE_SIZE = 120;

// ── Setup screen (no data mode) ──────────────────────────────────────────────
async function checkAndBoot() {
  const status = await api('/api/status');
  if (status.ready) {
    await boot();
  } else {
    document.getElementById('splash').classList.add('hidden');
    showSetupScreen();
  }
}

function showSetupScreen() {
  document.getElementById('welcome-screen').classList.remove('hidden');

  const _THEME_MIGRATIONS = { nord: '', slate: 'midnight', mocha: 'copper', arctic: 'light', gemini: 'midnight', dracula: 'midnight', rose: 'ume' };
  const tp = document.getElementById('setup-theme-sel');
  let saved = localStorage.getItem('promptdiver-theme') || '';
  if (saved in _THEME_MIGRATIONS) saved = _THEME_MIGRATIONS[saved];
  tp.value = saved; applyTheme(saved);
  tp.addEventListener('change', () => { applyTheme(tp.value); localStorage.setItem('promptdiver-theme', tp.value); });

  const zone = document.getElementById('file-drop');
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drop-hover'); });
  zone.addEventListener('dragleave', e => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('drop-hover'); });
  zone.addEventListener('drop', async e => {
    e.preventDefault();
    zone.classList.remove('drop-hover');
    await handleDropItems([...e.dataTransfer.items]);
  });

  document.getElementById('file-input').addEventListener('change', async e => {
    const files = [...e.target.files].filter(f => /^conversations.*\.json$/i.test(f.name));
    if (!files.length) return setSetupStatus('No conversations-*.json files found in the selected folder.', 'error');
    await sendConversations(files);
  });
}

async function handleDropItems(items) {
  const convFiles = [];
  for (const item of items) {
    const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
    if (!entry) continue;
    if (entry.isDirectory) {
      const subs = await readDirEntries(entry);
      for (const sub of subs) {
        if (sub.isFile && /^conversations.*\.json$/i.test(sub.name))
          convFiles.push(await entryToFile(sub));
      }
    } else if (entry.isFile && /^conversations.*\.json$/i.test(entry.name)) {
      convFiles.push(await entryToFile(entry));
    }
  }
  if (!convFiles.length)
    return setSetupStatus('No conversations-*.json files found. Drop the unzipped export folder.', 'error');
  await sendConversations(convFiles);
}

function readDirEntries(dirEntry) {
  return new Promise(resolve => {
    dirEntry.createReader().readEntries(entries => resolve(entries), () => resolve([]));
  });
}

function entryToFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function sendConversations(files) {
  setSetupStatus('Reading files…', 'loading');
  try {
    const allConvs = [];
    for (const file of files) {
      const data = JSON.parse(await file.text());
      if (Array.isArray(data)) allConvs.push(...data);
    }
    setSetupStatus(`Sending ${allConvs.length.toLocaleString()} conversations…`, 'loading');
    const result = await api('/api/setup', { conversations: allConvs });
    if (!result.ok) throw new Error(result.error || 'Setup failed');
    setSetupStatus(`Loaded ${result.count.toLocaleString()} conversations — starting…`, 'ok');
    await new Promise(r => setTimeout(r, 700));
    document.getElementById('welcome-screen').classList.add('hidden');
    await boot();
  } catch (err) {
    setSetupStatus('Error: ' + err.message, 'error');
  }
}

function setSetupStatus(msg, type) {
  const el = document.getElementById('welcome-status');
  el.textContent = msg;
  el.className = type || '';
}

// ── Sidecar backup / restore ─────────────────────────────────────────────────
async function exportSidecar() {
  const sidecar = await api('/api/sidecar/export');
  downloadBlob(JSON.stringify(sidecar, null, 2), '.promptdiver.json', 'application/json');
}

async function importSidecar(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!data.version || !data.tags) throw new Error('Not a valid sidecar backup file');
    if (!confirm('Import backup? This replaces all current tags, flags, and edits with the backup\'s data.')) return;
    const result = await api('/api/sidecar/import', data);
    if (!result.ok) throw new Error(result.error || 'Import failed');
    allConversations = await api('/api/conversations');
    allTags = await api('/api/tags');
    applyFilters(); buildTagFilter();
    if (activeConvId) renderConvTags(activeConvId);
    const restoredTheme = data.prefs?.theme ?? '';
    if (restoredTheme !== undefined) {
      applyTheme(restoredTheme);
      localStorage.setItem('promptdiver-theme', restoredTheme);
      document.getElementById('theme-select').value = restoredTheme;
    }
  } catch (err) {
    alert('Import error: ' + err.message);
  }
}

// ── Boot ────────────────────────────────────────────────────────────────────────
async function boot() {
  const [c, img, aud, proj, stats, tags] = await Promise.all([
    api('/api/conversations'), api('/api/images'), api('/api/audio'),
    api('/api/projects'), api('/api/stats'), api('/api/tags'),
  ]);
  allConversations = c; allImages = img; allAudio = aud; projects = proj; allTags = tags;

  document.getElementById('splash').classList.add('hidden');
  document.getElementById('app-bar').classList.remove('hidden');
  document.getElementById('tab-strip').classList.remove('hidden');
  document.getElementById('viewport').classList.remove('hidden');
  document.getElementById('brand-note').textContent = stats.conversations.toLocaleString() + ' convos';

  buildFilters(stats);
  buildTagFilter();
  applyBadges(stats);
  applyFilters();
  renderImages('all', '');
  renderAudio('all', '');
  renderProjects();

  document.getElementById('search-input').addEventListener('input', debounce(applyFilters, 180));
  ['pick-model', 'pick-year', 'pick-sort']
    .forEach(id => document.getElementById(id).addEventListener('change', applyFilters));
  document.getElementById('pick-project').addEventListener('change', () => {
    applyFilters();
    if (document.getElementById('pick-project').value && filteredConversations.length > 0)
      openConv(filteredConversations[0].id);
  });
  document.getElementById('label-filter-btn').addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('label-filter-drop').classList.toggle('hidden');
  });
  document.addEventListener('click', e => {
    const wrap = document.getElementById('label-filter-wrap');
    if (wrap && !wrap.contains(e.target))
      document.getElementById('label-filter-drop').classList.add('hidden');
  });

  // Label popover — single conv
  document.getElementById('btn-add-labels').addEventListener('click', e => {
    e.stopPropagation();
    const pop = document.getElementById('label-popup');
    if (pop.classList.contains('hidden')) openTagPopover({ type: 'conv', id: activeConvId }, e.currentTarget);
    else closeTagPopover();
  });
  // Bulk tag bar
  document.getElementById('btn-multisel-tag').addEventListener('click', e => {
    e.stopPropagation();
    const pop = document.getElementById('label-popup');
    if (pop.classList.contains('hidden')) openTagPopover({ type: 'selection' }, e.currentTarget);
    else closeTagPopover();
  });
  document.getElementById('btn-multisel-clear').addEventListener('click', clearSelection);
  // Tag create
  document.getElementById('add-label-btn').addEventListener('click', createTag);
  document.getElementById('new-label-name').addEventListener('keydown', e => { if (e.key === 'Enter') createTag(); });
  // Palette swatch clicks
  document.querySelectorAll('.pal-swatch').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('new-label-color').value = b.dataset.c;
    document.querySelectorAll('.pal-swatch').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
  }));
  // Close popover on outside click
  document.addEventListener('click', e => {
    const pop = document.getElementById('label-popup');
    if (!pop.classList.contains('hidden') && !pop.contains(e.target) &&
        !['btn-add-labels', 'btn-multisel-tag'].includes(e.target.id))
      closeTagPopover();
  });
  document.querySelectorAll('.tab-item').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // Meta accordion (mobile only)
  document.getElementById('meta-toggle').addEventListener('click', () => {
    const meta = document.getElementById('pane-meta');
    const arrow = document.getElementById('meta-arrow');
    const collapsed = meta.classList.toggle('meta-folded');
    arrow.textContent = collapsed ? '▸' : '▾';
  });

  // Hamburger + sidebar veil
  document.getElementById('btn-hamburger').addEventListener('click', toggleSidebar);
  document.getElementById('sidebar-veil').addEventListener('click', closeSidebar);
  if (isMobile()) closeSidebar();

  // Select mode toggle
  document.getElementById('btn-select-mode').addEventListener('click', toggleSelectMode);

  // Sidecar backup / restore
  document.getElementById('btn-export-data').addEventListener('click', exportSidecar);
  document.getElementById('import-data-file').addEventListener('change', e => {
    if (e.target.files[0]) importSidecar(e.target.files[0]);
    e.target.value = '';
  });

  // Reader actions
  document.getElementById('btn-export-md').addEventListener('click', exportMarkdown);
  document.getElementById('btn-export-pdf').addEventListener('click', () => window.print());
  document.getElementById('btn-rename').addEventListener('click', renameActive);
  document.getElementById('btn-del-conv').addEventListener('click', deleteActive);
  document.getElementById('btn-star').addEventListener('click', () => toggleFlag('starred'));
  document.getElementById('btn-pin').addEventListener('click', () => toggleFlag('pinned'));

  // Image gallery controls
  document.querySelectorAll('#gallery-chips .type-chip').forEach(b => b.addEventListener('click', () => {
    setActiveChip('#gallery-chips', b);
    renderImages(b.dataset.type, document.getElementById('gallery-query').value);
  }));
  document.getElementById('gallery-query').addEventListener('input', debounce(() =>
    renderImages(activeChip('#gallery-chips', 'type'), document.getElementById('gallery-query').value), 200));
  wirePager('ip', () => imgPage, n => { imgPage = clampPage(n, filteredImages); renderImgPage(); },
    () => lastPage(filteredImages));

  // Audio gallery controls
  document.querySelectorAll('#clips-chips .type-chip').forEach(b => b.addEventListener('click', () => {
    setActiveChip('#clips-chips', b);
    renderAudio(b.dataset.role, document.getElementById('clips-query').value);
  }));
  document.getElementById('clips-query').addEventListener('input', debounce(() =>
    renderAudio(activeChip('#clips-chips', 'role'), document.getElementById('clips-query').value), 200));
  wirePager('cp', () => audPage, n => { audPage = clampPage(n, filteredAudio); renderAudPage(); },
    () => lastPage(filteredAudio));

  // Trash controls
  document.querySelectorAll('#trash-section-btns .type-chip').forEach(b => b.addEventListener('click', () => {
    setActiveChip('#trash-section-btns', b); trashSection = b.dataset.section; renderTrash();
  }));
  document.getElementById('btn-empty-trash').addEventListener('click', emptyTrash);

  // Filter panel + prefs panel
  const filterPanel = document.getElementById('filter-panel');
  const prefsPanel = document.getElementById('prefs-panel');

  document.getElementById('btn-filter').addEventListener('click', e => {
    e.stopPropagation();
    prefsPanel.classList.add('hidden');
    filterPanel.classList.toggle('filters-active');
  });
  document.getElementById('btn-settings').addEventListener('click', e => {
    e.stopPropagation();
    filterPanel.classList.remove('filters-active');
    prefsPanel.classList.toggle('hidden');
  });
  document.addEventListener('click', e => {
    if (!prefsPanel.classList.contains('hidden') && !prefsPanel.contains(e.target))
      prefsPanel.classList.add('hidden');
    if (filterPanel.classList.contains('filters-active') && !filterPanel.contains(e.target) && e.target.id !== 'btn-filter')
      filterPanel.classList.remove('filters-active');
  });

  // Theme — sidecar wins over localStorage; migrate stale names
  const _THEME_MIGRATIONS = { nord: '', slate: 'midnight', mocha: 'copper', arctic: 'light', gemini: 'midnight', dracula: 'midnight', rose: 'ume' };
  const tp = document.getElementById('theme-select');
  let saved = localStorage.getItem('promptdiver-theme') || '';
  if (saved in _THEME_MIGRATIONS) { saved = _THEME_MIGRATIONS[saved]; localStorage.setItem('promptdiver-theme', saved); }
  const sidecarTheme = stats.prefs?.theme || '';
  if (sidecarTheme) { saved = sidecarTheme; localStorage.setItem('promptdiver-theme', saved); }
  tp.value = saved; applyTheme(saved);
  tp.addEventListener('change', () => {
    applyTheme(tp.value);
    localStorage.setItem('promptdiver-theme', tp.value);
    api('/api/prefs', { theme: tp.value });
  });

  // Keyboard + zoom
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); const s = document.getElementById('search-input'); s.focus(); s.select(); }
    if (e.key === 'Escape') {
      if (filterPanel.classList.contains('filters-active')) { filterPanel.classList.remove('filters-active'); return; }
      if (!prefsPanel.classList.contains('hidden')) { prefsPanel.classList.add('hidden'); return; }
      if (document.activeElement === document.getElementById('search-input')) { document.getElementById('search-input').value = ''; applyFilters(); }
    }
  });
  document.getElementById('zoom').addEventListener('click', e => { if (e.target.id === 'zoom') closeLightbox(); });
  document.getElementById('zoom-x').addEventListener('click', closeLightbox);
  document.getElementById('zoom-prev').addEventListener('click', e => { e.stopPropagation(); lightboxNav(-1); });
  document.getElementById('zoom-next').addEventListener('click', e => { e.stopPropagation(); lightboxNav(1); });
  document.addEventListener('keydown', e => {
    if (!document.getElementById('zoom').classList.contains('open')) return;
    if (e.key === 'Escape') closeLightbox();
    if (e.key === 'ArrowLeft') lightboxNav(-1);
    if (e.key === 'ArrowRight') lightboxNav(1);
  });
}

function applyBadges(stats) {
  document.getElementById('tab-conv-count').textContent = stats.conversations.toLocaleString();
  document.getElementById('tab-proj-count').textContent = (stats.projects || 0).toLocaleString();
  document.getElementById('tab-img-count').textContent = stats.images.toLocaleString();
  document.getElementById('tab-aud-count').textContent = (stats.audio || 0).toLocaleString();
}
async function refreshBadges() { applyBadges(await api('/api/stats')); }

// ── Tabs ────────────────────────────────────────────────────────────────────────
let trashSection = 'conversations';
function switchTab(tab) {
  document.querySelectorAll('.tab-item').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  });
  document.getElementById('conv-pane').style.display = tab === 'conv' ? 'flex' : 'none';
  ['projects', 'images', 'audio', 'trash'].forEach(t => {
    const id = t === 'images' ? 'images-panel' : t + '-tab';
    document.getElementById(id).classList.toggle('active', tab === t);
  });
  const showTopFilters = tab === 'conv';
  document.getElementById('searchbox').style.visibility = showTopFilters ? 'visible' : 'hidden';
  document.getElementById('filter-panel').classList.toggle('filters-hidden', !showTopFilters);
  document.getElementById('btn-filter').classList.toggle('filters-hidden', !showTopFilters);
  if (!showTopFilters) document.getElementById('filter-panel').classList.remove('filters-active');
  if (tab === 'trash') loadTrash();
}

// ── Filters / sort ────────────────────────────────────────────────────────────
function buildFilters(stats) {
  const ms = document.getElementById('pick-model');
  Object.keys(stats.models).sort().forEach(m => ms.appendChild(new Option(m || 'unknown', m)));
  const ys = document.getElementById('pick-year');
  Object.keys(stats.years).forEach(y => ys.appendChild(new Option(y, y)));
  buildProjectFilter();
}
function buildProjectFilter() {
  const pf = document.getElementById('pick-project');
  pf.innerHTML = '<option value="">all projects</option>';
  projects.forEach(p => pf.appendChild(new Option(
    (p.kind === 'project' ? '📁 ' : '🤖 ') + projDisplayName(p) + ` (${p.count})`, p.id)));
}
function projDisplayName(p) { return p.name || p.hint || shortGizmo(p.id); }

function applyFilters() {
  const q = (document.getElementById('search-input').value || '').trim().toLowerCase();
  const model = document.getElementById('pick-model').value;
  const year = document.getElementById('pick-year').value;
  const project = document.getElementById('pick-project').value;
  const sort = document.getElementById('pick-sort').value;

  filteredConversations = allConversations.filter(c => {
    if (model && (c.model || '') !== model) return false;
    if (project && (c.gizmo || '') !== project) return false;
    if (filterUntagged && (c.tags || []).length) return false;
    if (!filterUntagged && selectedTagIds.size && ![...selectedTagIds].every(id => (c.tags || []).includes(id))) return false;
    if (year && c.create_time && new Date(c.create_time * 1000).getFullYear().toString() !== year) return false;
    if (q && !(c.title || '').toLowerCase().includes(q) && !(c.preview || '').toLowerCase().includes(q)) return false;
    return true;
  });
  filteredConversations.sort((a, b) => {
    switch (sort) {
      case 'asc': return (a.create_time || 0) - (b.create_time || 0);
      case 'title': return (a.title || '').localeCompare(b.title || '');
      case 'model': { const m = (a.model || '').localeCompare(b.model || ''); return m || (b.create_time || 0) - (a.create_time || 0); }
      case 'starred': { const s = (b.starred ? 1 : 0) - (a.starred ? 1 : 0); return s || (b.create_time || 0) - (a.create_time || 0); }
      default: return (b.create_time || 0) - (a.create_time || 0);
    }
  });
  filteredConversations.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  document.getElementById('result-pill').textContent = filteredConversations.length.toLocaleString() + ' conversations';
  document.getElementById('btn-filter').classList.toggle('on', !!(model || year || project || selectedTagIds.size || filterUntagged || sort !== 'desc'));
  renderList(q);
}

// ── Sidebar list ────────────────────────────────────────────────────────────────
function renderList(q = '') {
  const list = document.getElementById('conv-roll');
  document.getElementById('conv-tally').textContent = filteredConversations.length.toLocaleString() + ' conversations';
  if (!filteredConversations.length) { list.innerHTML = '<div class="no-match">no results</div>'; return; }
  const frag = document.createDocumentFragment();
  filteredConversations.forEach(c => {
    const el = document.createElement('div');
    el.className = 'conv-entry' + (c.id === activeConvId ? ' active' : '');
    el.dataset.id = c.id;
    const model = c.model || '';
    const mcls = /o[13]/.test(model) ? 'gpto' : (model.includes('4') || model.includes('5')) ? 'gpt4' : '';
    const sm = model.replace('gpt-', '').replace('-latest', '').replace('-preview', '');
    const icons = (c.pinned ? '📌' : '') + (c.starred ? '⭐' : '') + (c.gizmo_kind === 'project' ? '📁' : '');
    const convTags = (c.tags || []).map(tid => allTags.find(x => x.id === tid)).filter(Boolean);
    const MAX_TAGS = 3;
    const visibleTags = convTags.slice(0, MAX_TAGS);
    const hiddenCount = convTags.length - visibleTags.length;
    const tagPillsHtml = visibleTags.map(t => tagPillHtml(t)).join('');
    const overflowPill = hiddenCount > 0 ? `<span class="label-badge-more">+${hiddenCount}</span>` : '';
    const tagsRow = convTags.length ? `<div class="ce-tags">${tagPillsHtml}${overflowPill}</div>` : '';
    el.innerHTML = `
      <input type="checkbox" class="conv-chk" title="Select" ${selectedConvIds.has(c.id) ? 'checked' : ''}>
      <div class="ce-title">${icons ? `<span class="title-ico">${icons}</span>` : ''}${hl(escHtml(c.title || 'Untitled'), q)}</div>
      <div class="ce-meta">
        <span class="ce-date">${c.create_time ? fmtDate(c.create_time) : ''}</span>
        ${model ? `<span class="ce-model ${mcls}">${escHtml(sm)}</span>` : ''}
      </div>
      ${tagsRow}
      ${c.preview ? `<div class="ce-preview">${hl(escHtml(c.preview), q)}</div>` : ''}
      <button class="remove-btn" title="Move to trash">🗑</button>`;
    el.querySelector('.conv-chk').addEventListener('click', e => { e.stopPropagation(); toggleConvSelect(c.id, e.target.checked); });
    el.querySelector('.remove-btn').addEventListener('click', e => { e.stopPropagation(); trashConversation(c.id); });
    el.addEventListener('click', () => openConv(c.id));
    frag.appendChild(el);
  });
  list.innerHTML = ''; list.appendChild(frag);
}

// ── Reader ──────────────────────────────────────────────────────────────────────
async function openConv(id) {
  activeConvId = id;
  if (isMobile()) closeSidebar();
  document.querySelectorAll('.conv-entry').forEach(el => el.classList.toggle('active', el.dataset.id === id));
  document.getElementById('pane-idle').classList.add('hidden');
  document.getElementById('pane-head').classList.remove('hidden');
  document.getElementById('pane-meta').classList.remove('meta-folded');
  document.getElementById('meta-arrow').textContent = '▾';
  document.getElementById('thread').classList.remove('hidden');
  document.getElementById('thread').innerHTML = '<div class="idle-hint" style="padding:32px">Loading…</div>';

  const conv = await api(`/api/conversation/${encodeURIComponent(id)}`);
  if (!conv || conv.error) { document.getElementById('thread').innerHTML = '<div style="padding:32px;color:var(--rose)">Failed to load.</div>'; return; }
  activeConv = conv;

  const msgs = buildChain(conv);
  const q = (document.getElementById('search-input').value || '').trim().toLowerCase();
  const gz = (allConversations.find(c => c.id === id) || {});
  document.getElementById('conv-title').textContent = conv.title || 'Untitled';
  document.getElementById('conv-date').textContent = conv.create_time ? '📅 ' + fmtDate(conv.create_time, true) : '';
  document.getElementById('conv-model').textContent = conv.default_model_slug ? '🤖 ' + conv.default_model_slug : '';
  const proj = projects.find(p => p.id === gz.gizmo);
  document.getElementById('conv-proj').textContent = proj ? (proj.kind === 'project' ? '📁 ' : '🤖 ') + projDisplayName(proj) : '';
  document.getElementById('conv-msgs').textContent = `💬 ${msgs.length} messages`;
  renderConvTags(id);
  updateFlagButtons(conv.flags || {});

  const el = document.getElementById('thread');
  el.innerHTML = '<div id="thread-inner"></div>';
  const container = document.getElementById('thread-inner');
  msgs.forEach(msg => {
    const role = msg.author?.role || '';
    if (role === 'system') return;
    const parts = msg.content?.parts || [];
    if (!parts.length) return;
    const { html: bodyHtml, citations } = renderParts(parts, q);
    if (!bodyHtml.trim() && !citations.length) return;
    const nodeId = msg.id || '';
    const block = document.createElement('div');
    if (role === 'tool') {
      block.className = 'chat-bubble from-tool';
      block.innerHTML = `<div class="bubble-head"><span class="speaker-tag assistant">ChatGPT</span><span class="speaker-rule"></span></div><div class="bubble-content">${bodyHtml}</div>${renderCitations(citations)}`;
    } else {
      block.className = `chat-bubble ${role === 'assistant' ? 'from-ai' : 'from-' + role}`;
      const label = role === 'user' ? 'You' : role === 'assistant' ? 'ChatGPT' : role;
      const ts = msg.create_time ? `<span class="bubble-ts">${fmtDate(msg.create_time, true)}</span>` : '';
      const edited = msg._edited ? '<span class="edit-flag">· edited</span>' : '';
      block.innerHTML = `
        <div class="bubble-head"><span class="speaker-tag ${role}">${label}</span>${ts}${edited}<span class="speaker-rule"></span></div>
        <div class="bubble-content">${bodyHtml}</div>
        ${renderCitations(citations)}
        <div class="bubble-tools">
          <button class="bubble-ctrl btn-edit-msg" title="Edit">✎</button>
          <button class="bubble-ctrl danger btn-del-msg" title="Delete">🗑</button>
        </div>`;
      block.querySelector('.btn-edit-msg').addEventListener('click', () => editMessage(block, nodeId, msg));
      block.querySelector('.btn-del-msg').addEventListener('click', () => trashMessage(nodeId));
    }
    container.appendChild(block);
  });
  wireAudioPlayers(container);
  el.scrollTop = 0;
}

function buildChain(conv) {
  if (!conv.mapping) return [];
  const m = conv.mapping;
  let nid = conv.current_node;
  const chain = [], seen = new Set();
  while (nid && !seen.has(nid)) {
    seen.add(nid);
    const node = m[nid]; if (!node) break;
    const msg = node.message, role = msg?.author?.role;
    if (role && role !== 'system' && msg?.content) {
      if (role === 'tool') {
        if ((msg.content.parts || []).some(p => p?.content_type === 'image_asset_pointer')) chain.push(msg);
      } else chain.push(msg);
    }
    nid = node.parent;
  }
  return chain.reverse();
}

function extractCitations(text) {
  const citations = [];
  let clean = text.replace(/product\["[^"]*",\s*"([^"]+)",\s*(\{(?:[^{}]|\{[^{}]*\})*\})\]/g, (_, name, jsonStr) => {
    let desc = '';
    try { desc = JSON.parse(jsonStr).description || ''; } catch {}
    citations.push({ type: 'product', name, desc });
    return '';
  });
  clean = clean.replace(/link_title([^\n]*?)turn0(?:search|product)\d+/g, (_, linkText) => {
    const t = linkText.trim();
    if (t) citations.push({ type: 'link', name: t });
    return t;
  });
  return { clean, citations };
}

function renderCitations(citations) {
  if (!citations.length) return '';
  const seen = new Set();
  const unique = citations.filter(c => { if (seen.has(c.name)) return false; seen.add(c.name); return true; });
  const items = unique.map(c =>
    `<div class="src-entry"><span class="src-badge">${c.type === 'product' ? 'Product' : 'Source'}</span><span class="src-name">${escHtml(c.name)}</span>${c.desc ? `<div class="src-desc">${escHtml(c.desc)}</div>` : ''}</div>`
  ).join('');
  return `<div class="src-list"><div class="src-hdr">Sources</div>${items}</div>`;
}

function renderParts(parts, q = '') {
  let html = '', citations = [];
  parts.forEach(p => {
    if (typeof p === 'string' && p.trim()) {
      const t = p.trim();
      if ((t.startsWith('{') || t.startsWith('[')) && /"(query|layout|carousel|image_group|image_search|num_per_query|aspect_ratio)"/.test(t)) return;
      if (/^\s*(■?image_group|■?image_search)/.test(t)) return;
      const { clean, citations: c } = extractCitations(t);
      citations = citations.concat(c);
      if (!clean.trim() && !c.length) { let r = marked.parse(t); if (q) r = hl(r, q); html += r; return; }
      if (clean.trim()) { let r = marked.parse(clean.trim()); if (q) r = hl(r, q); html += r; }
    } else if (p && typeof p === 'object') {
      switch (p.content_type) {
        case 'image_asset_pointer': {
          const url = `/img-by-id/${encodeURIComponent(p.asset_pointer || '')}`;
          html += `<div class="media-embed" data-ptr="${escHtml(p.asset_pointer || '')}"><img src="${url}" alt="image" loading="lazy" onclick="openLightboxByUrl('${url}')" onerror="showImgDebug(this)"></div>`;
          break;
        }
        case 'audio_transcription':
          if (p.text && p.text.trim()) { let r = marked.parse(p.text.trim()); if (q) r = hl(r, q); html += r; }
          break;
        case 'audio_asset_pointer': html += audioPlayer(p.asset_pointer); break;
        case 'real_time_user_audio_video_asset_pointer':
          html += audioPlayer(p.audio_asset_pointer && p.audio_asset_pointer.asset_pointer); break;
      }
    }
  });
  return { html, citations };
}

// ── Custom themed audio player ────────────────────────────────────────────────
function audioPlayer(ptr, byId) {
  if (!ptr && byId == null) return '';
  const url = byId != null ? `/audio/${byId}` : `/audio-by-id/${encodeURIComponent(ptr)}`;
  return `<div class="a-player" data-src="${url}">
    <button class="ap-btn" type="button">▶</button>
    <div class="ap-bar"><div class="ap-fill"></div></div>
    <span class="ap-time">0:00</span></div>`;
}
let currentAudio = null;
function wireAudioPlayers(root) {
  root.querySelectorAll('.a-player:not([data-wired])').forEach(el => {
    el.setAttribute('data-wired', '1');
    const url = el.dataset.src;
    const btn = el.querySelector('.ap-btn'), bar = el.querySelector('.ap-bar');
    const fill = el.querySelector('.ap-fill'), time = el.querySelector('.ap-time');
    let audio = null;
    const ensure = () => {
      if (audio) return audio;
      audio = new Audio(url); audio.preload = 'metadata';
      audio.addEventListener('loadedmetadata', () => { if (isFinite(audio.duration)) time.textContent = fmtTime(audio.duration); });
      audio.addEventListener('timeupdate', () => { if (audio.duration) { fill.style.width = (audio.currentTime / audio.duration * 100) + '%'; time.textContent = fmtTime(audio.duration - audio.currentTime); } });
      audio.addEventListener('pause', () => { btn.textContent = '▶'; });
      audio.addEventListener('play', () => { btn.textContent = '⏸'; });
      audio.addEventListener('ended', () => { btn.textContent = '▶'; fill.style.width = '0%'; });
      return audio;
    };
    btn.addEventListener('click', () => {
      const a = ensure();
      if (a.paused) { if (currentAudio && currentAudio !== a) currentAudio.pause(); a.play(); currentAudio = a; }
      else a.pause();
    });
    bar.addEventListener('click', e => { const a = ensure(); const r = bar.getBoundingClientRect(); if (a.duration) a.currentTime = ((e.clientX - r.left) / r.width) * a.duration; });
  });
}

// ── Tags ─────────────────────────────────────────────────────────────────────
let selectedConvIds = new Set(), tagTarget = null;

function tagPillHtml(t) {
  return `<span class="label-badge" style="--tp-bg:${escHtml(t.color)}">${escHtml(t.name)}</span>`;
}

let selectedTagIds = new Set();
let filterUntagged = false;

function buildTagFilter() {
  selectedTagIds.forEach(id => { if (!allTags.find(t => t.id === id)) selectedTagIds.delete(id); });
  const drop = document.getElementById('label-filter-drop');
  drop.innerHTML = '';

  const untaggedRow = document.createElement('label');
  untaggedRow.className = 'lf-row lf-untagged';
  untaggedRow.innerHTML = `<input type="checkbox" class="lf-chk"${filterUntagged ? ' checked' : ''}>
    <span class="label-dot" style="background:var(--text3)"></span>
    <span class="lf-name">untagged</span>`;
  untaggedRow.querySelector('.lf-chk').addEventListener('change', e => {
    filterUntagged = e.target.checked;
    if (filterUntagged) { selectedTagIds.clear(); buildTagFilter(); applyFilters(); return; }
    updateTagFilterBtn();
    applyFilters();
  });
  drop.appendChild(untaggedRow);

  if (allTags.length) {
    const div = document.createElement('div');
    div.className = 'lf-sep';
    drop.appendChild(div);
  }

  allTags.forEach(t => {
    const row = document.createElement('label');
    row.className = 'lf-row';
    row.innerHTML = `<input type="checkbox" class="lf-chk"${selectedTagIds.has(t.id) ? ' checked' : ''}>
      <span class="label-dot" style="background:${escHtml(t.color)}"></span>
      <span class="lf-name">${escHtml(t.name)}</span>
      <span class="lf-count">${t.count}</span>`;
    row.querySelector('.lf-chk').addEventListener('change', e => {
      if (e.target.checked) { filterUntagged = false; selectedTagIds.add(t.id); }
      else selectedTagIds.delete(t.id);
      updateTagFilterBtn();
      applyFilters();
    });
    drop.appendChild(row);
  });
  updateTagFilterBtn();
}

function updateTagFilterBtn() {
  const btn = document.getElementById('label-filter-btn');
  if (filterUntagged) { btn.textContent = 'untagged'; btn.classList.add('lf-on'); return; }
  if (!selectedTagIds.size) { btn.textContent = 'all tags'; btn.classList.remove('lf-on'); return; }
  const names = [...selectedTagIds].map(id => allTags.find(t => t.id === id)?.name).filter(Boolean);
  btn.textContent = names.length === 1 ? `🏷 ${names[0]}` : `🏷 ${names.length} tags`;
  btn.classList.add('lf-on');
}

function renderConvTags(cid) {
  cid = cid || activeConvId;
  const conv = allConversations.find(c => c.id === cid);
  const tags = (conv && conv.tags) || [];
  document.getElementById('conv-labels').innerHTML = tags.map(tid => {
    const t = allTags.find(x => x.id === tid);
    return t ? tagPillHtml(t) : '';
  }).join('');
}

// ── Sidebar collapse / responsive ───────────────────────────────────────────
function isMobile() { return window.innerWidth <= 768; }

function openSidebar() {
  document.getElementById('sidebar').classList.remove('collapsed');
  if (isMobile()) document.getElementById('sidebar-veil').classList.add('visible');
}
function closeSidebar() {
  document.getElementById('sidebar').classList.add('collapsed');
  document.getElementById('sidebar-veil').classList.remove('visible');
}
function toggleSidebar() {
  document.getElementById('sidebar').classList.contains('collapsed') ? openSidebar() : closeSidebar();
}

// ── Select mode ───────────────────────────────────────────────────────────────
let selectModeActive = false;
function toggleSelectMode() {
  selectModeActive = !selectModeActive;
  document.getElementById('conv-roll').classList.toggle('select-mode', selectModeActive);
  document.getElementById('btn-select-mode').classList.toggle('on', selectModeActive);
  if (!selectModeActive) clearSelection();
}

// ── Multi-select ──────────────────────────────────────────────────────────────
function toggleConvSelect(id, checked) {
  if (checked) selectedConvIds.add(id);
  else selectedConvIds.delete(id);
  document.querySelector(`.conv-entry[data-id="${id}"]`)?.classList.toggle('selected', checked);
  updateBulkBar();
}
function clearSelection() {
  selectedConvIds.clear();
  document.querySelectorAll('.conv-entry.selected').forEach(el => el.classList.remove('selected'));
  document.querySelectorAll('.conv-chk').forEach(cb => { cb.checked = false; });
  if (selectModeActive) { selectModeActive = false; document.getElementById('conv-roll').classList.remove('select-mode'); document.getElementById('btn-select-mode').classList.remove('on'); }
  updateBulkBar();
}
function updateBulkBar() {
  const n = selectedConvIds.size;
  document.getElementById('multisel-bar').classList.toggle('hidden', n === 0);
  document.getElementById('multisel-count').textContent = `${n} selected`;
  document.getElementById('conv-roll').classList.toggle('selecting', n > 0);
}

// ── Tag popover ───────────────────────────────────────────────────────────────
function getTargetCids() {
  if (!tagTarget) return [];
  if (tagTarget.type === 'conv') return tagTarget.id ? [tagTarget.id] : [];
  if (tagTarget.type === 'selection') return [...selectedConvIds];
  if (tagTarget.type === 'project') return allConversations.filter(c => c.gizmo === tagTarget.gizmo).map(c => c.id);
  return [];
}

function openTagPopover(target, anchorEl) {
  tagTarget = target || { type: 'conv', id: activeConvId };
  const rect = (anchorEl || document.getElementById('btn-add-labels')).getBoundingClientRect();
  const pop = document.getElementById('label-popup');
  pop.style.top = (rect.bottom + 6) + 'px';
  pop.style.right = (window.innerWidth - rect.right) + 'px';
  pop.classList.remove('hidden');
  renderTagPopover();
}
function closeTagPopover() {
  document.getElementById('label-popup').classList.add('hidden');
  tagTarget = null;
}

function renderTagPopover() {
  const cids = getTargetCids();
  let header = '';
  if (tagTarget.type === 'conv') {
    const conv = allConversations.find(c => c.id === tagTarget.id);
    header = conv ? escHtml((conv.title || 'Untitled').slice(0, 36)) : '';
  } else if (tagTarget.type === 'selection') {
    header = `${cids.length} conversation${cids.length !== 1 ? 's' : ''}`;
  } else if (tagTarget.type === 'project') {
    const p = projects.find(x => x.id === tagTarget.gizmo);
    header = `${escHtml(projDisplayName(p))} <span class="label-count">${cids.length}</span>`;
  }
  document.getElementById('label-pop-head').innerHTML = header;

  const list = document.getElementById('label-pop-list');
  list.innerHTML = '';
  if (!allTags.length) {
    list.innerHTML = '<div class="label-none">No tags yet — create one below</div>';
    return;
  }
  allTags.forEach(t => {
    const withTag = cids.filter(cid => (allConversations.find(c => c.id === cid)?.tags || []).includes(t.id)).length;
    const allOn = cids.length > 0 && withTag === cids.length;
    const someOn = withTag > 0 && withTag < cids.length;
    const row = document.createElement('div');
    row.className = 'label-row';
    row.innerHTML = `
      <label class="label-pick">
        <input type="checkbox" ${allOn ? 'checked' : ''}>
        <span class="label-dot label-dot-edit" style="background:${escHtml(t.color)}" title="Change color"></span>
        <input type="color" class="lbl-color-pick" value="${escHtml(t.color)}" style="display:none">
        <span class="label-text" title="Click to rename">${escHtml(t.name)}</span>
        <input type="text" class="label-rename" value="${escHtml(t.name)}" maxlength="32" style="display:none">
        ${someOn ? `<span class="label-partial">${withTag}/${cids.length}</span>` : ''}
      </label>
      <button class="label-remove" title="Delete tag">×</button>`;
    const cb = row.querySelector('input[type="checkbox"]');
    if (someOn) cb.indeterminate = true;
    cb.addEventListener('change', async () => {
      const newVal = someOn ? true : cb.checked;
      await applyTag(t.id, newVal);
    });
    const dot = row.querySelector('.label-dot-edit');
    const picker = row.querySelector('.lbl-color-pick');
    dot.addEventListener('click', e => { e.preventDefault(); picker.click(); });
    picker.addEventListener('change', async () => {
      const d = await api('/api/tag/update', { id: t.id, color: picker.value });
      if (!d.ok) return;
      allTags = await api('/api/tags');
      buildTagFilter(); renderTagPopover(); renderConvTags(activeConvId); applyFilters();
    });
    const nameSpan = row.querySelector('.label-text');
    const renameInput = row.querySelector('.label-rename');
    nameSpan.addEventListener('click', e => {
      e.preventDefault();
      nameSpan.style.display = 'none';
      renameInput.style.display = '';
      renameInput.focus();
      renameInput.select();
    });
    const commitRename = async () => {
      const newName = renameInput.value.trim();
      if (!newName || newName === t.name) { nameSpan.style.display = ''; renameInput.style.display = 'none'; return; }
      const d = await api('/api/tag/update', { id: t.id, name: newName });
      if (!d.ok) { nameSpan.style.display = ''; renameInput.style.display = 'none'; return; }
      allTags = await api('/api/tags');
      buildTagFilter(); renderTagPopover(); renderConvTags(activeConvId); applyFilters();
    };
    renameInput.addEventListener('blur', commitRename);
    renameInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); renameInput.blur(); }
      if (e.key === 'Escape') { renameInput.value = t.name; renameInput.blur(); }
    });
    row.querySelector('.label-remove').addEventListener('click', async () => {
      if (!confirm(`Delete tag "${t.name}"? It will be removed from all conversations.`)) return;
      const d = await api('/api/tag/delete', { id: t.id });
      if (!d.ok) return;
      allTags = await api('/api/tags');
      allConversations.forEach(c => { c.tags = (c.tags || []).filter(x => x !== t.id); });
      buildTagFilter(); renderTagPopover(); renderConvTags(); applyFilters();
    });
    list.appendChild(row);
  });
}

async function applyTag(tid, value) {
  const cids = getTargetCids();
  if (!cids.length) return;
  const d = await api('/api/tag/assign_many', { tag_id: tid, cids, value });
  if (!d.ok) return;
  cids.forEach(cid => {
    const item = allConversations.find(c => c.id === cid);
    if (!item) return;
    if (value) item.tags = [...new Set([...(item.tags || []), tid])];
    else item.tags = (item.tags || []).filter(x => x !== tid);
  });
  if (tagTarget.type === 'conv') renderConvTags(tagTarget.id);
  allTags = await api('/api/tags');
  buildTagFilter(); renderTagPopover(); applyFilters();
}

async function createTag() {
  const name = document.getElementById('new-label-name').value.trim();
  const color = document.getElementById('new-label-color').value;
  if (!name) return;
  const d = await api('/api/tag/define', { name, color });
  if (!d.ok) return alert('Error: ' + d.error);
  allTags = await api('/api/tags');
  buildTagFilter(); renderTagPopover();
  document.getElementById('new-label-name').value = '';
}

// ── Conversation edit/delete ──────────────────────────────────────────────────
function updateFlagButtons(flags) {
  const star = document.getElementById('btn-star'), pin = document.getElementById('btn-pin');
  star.classList.toggle('on', !!flags.starred); star.textContent = flags.starred ? '⭐' : '🌟';
  pin.classList.toggle('on', !!flags.pinned);
}
async function toggleFlag(flag) {
  if (!activeConvId) return;
  const item = allConversations.find(c => c.id === activeConvId);
  const next = !(item && item[flag]);
  const d = await api('/api/flag', { id: activeConvId, flag, value: next });
  if (!d.ok) return alert('Error: ' + d.error);
  if (item) item[flag] = next;
  if (activeConv) { activeConv.flags = activeConv.flags || {}; activeConv.flags[flag] = next; updateFlagButtons(activeConv.flags); }
  applyFilters();
}
async function renameActive() {
  if (!activeConvId) return;
  const cur = (allConversations.find(c => c.id === activeConvId) || {}).title || '';
  const title = prompt('Rename conversation:', cur);
  if (title === null) return;
  const d = await api('/api/edit/title', { id: activeConvId, title });
  if (!d.ok) return alert('Error: ' + d.error);
  const item = allConversations.find(c => c.id === activeConvId);
  if (item) item.title = title.trim() || 'Untitled';
  document.getElementById('conv-title').textContent = item.title;
  applyFilters();
}
async function deleteActive() {
  if (!activeConvId) return;
  if (!confirm('Move this conversation to trash? (reversible)')) return;
  trashConversation(activeConvId);
}
async function trashConversation(id) {
  const d = await api('/api/trash', { kind: 'conversation', id });
  if (!d.ok) return alert('Error: ' + d.error);
  allConversations = allConversations.filter(c => c.id !== id);
  if (activeConvId === id) {
    activeConvId = activeConv = null;
    document.getElementById('pane-idle').classList.remove('hidden');
    document.getElementById('pane-head').classList.add('hidden');
    document.getElementById('thread').classList.add('hidden');
  }
  applyFilters(); refreshBadges(); document.getElementById('tab-trash-count').textContent =
    (+document.getElementById('tab-trash-count').textContent || 0) + 1;
}
async function trashMessage(nodeId) {
  if (!activeConvId || !nodeId) return;
  if (!confirm('Delete this message? (reversible)')) return;
  const d = await api('/api/trash', { kind: 'message', cid: activeConvId, node: nodeId });
  if (!d.ok) return alert('Error: ' + d.error);
  openConv(activeConvId); bumpTrash();
}
function editMessage(block, nodeId, msg) {
  if (!nodeId) return;
  const body = block.querySelector('.bubble-content');
  const original = (msg.content?.parts || []).filter(p => typeof p === 'string').join('\n\n');
  const ta = document.createElement('textarea');
  ta.className = 'edit-area'; ta.value = original;
  const row = document.createElement('div'); row.className = 'edit-row';
  row.innerHTML = `<button class="bubble-ctrl btn-cancel">cancel</button><button class="bubble-ctrl btn-save" style="border-color:var(--gold);color:var(--gold)">save</button>`;
  body.style.display = 'none'; body.after(ta, row);
  ta.focus();
  row.querySelector('.btn-cancel').addEventListener('click', () => { ta.remove(); row.remove(); body.style.display = ''; });
  row.querySelector('.btn-save').addEventListener('click', async () => {
    const d = await api('/api/edit/message', { cid: activeConvId, node: nodeId, text: ta.value });
    if (!d.ok) return alert('Error: ' + d.error);
    openConv(activeConvId);
  });
}
function bumpTrash() { document.getElementById('tab-trash-count').textContent = (+document.getElementById('tab-trash-count').textContent || 0) + 1; }

// ── Markdown export ─────────────────────────────────────────────────────────────
function exportMarkdown() {
  if (!activeConv) return;
  const conv = activeConv, msgs = buildChain(conv);
  const lines = [`# ${conv.title || 'Untitled'}`, ''];
  if (conv.create_time) lines.push(`*Date:* ${fmtDate(conv.create_time, true)}  `);
  if (conv.default_model_slug) lines.push(`*Model:* ${conv.default_model_slug}  `);
  lines.push('', '---', '');
  msgs.forEach(msg => {
    const role = msg.author?.role || ''; if (role === 'system') return;
    const label = role === 'user' ? 'You' : 'ChatGPT';
    const chunks = [];
    (msg.content?.parts || []).forEach(p => {
      if (typeof p === 'string' && p.trim()) {
        const t = p.trim();
        if ((t.startsWith('{') || t.startsWith('[')) && /"(query|layout|carousel|image_group|image_search)"/.test(t)) return;
        chunks.push(t);
      } else if (p && typeof p === 'object') {
        if (p.content_type === 'image_asset_pointer') chunks.push(`![image](/img-by-id/${encodeURIComponent(p.asset_pointer || '')})`);
        else if (p.content_type === 'audio_transcription' && p.text?.trim()) chunks.push(p.text.trim());
        else if (p.content_type === 'audio_asset_pointer') chunks.push(`[🎙 audio](/audio-by-id/${encodeURIComponent(p.asset_pointer || '')})`);
        else if (p.content_type === 'real_time_user_audio_video_asset_pointer') { const ap = p.audio_asset_pointer?.asset_pointer; if (ap) chunks.push(`[🎙 audio](/audio-by-id/${encodeURIComponent(ap)})`); }
      }
    });
    if (chunks.length) lines.push(`## ${label}`, '', chunks.join('\n\n'), '');
  });
  const slug = (conv.title || 'conversation').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'conversation';
  downloadBlob(lines.join('\n'), `${slug}.md`, 'text/markdown');
}
function downloadBlob(text, filename, mime) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  a.download = filename; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

// ── Image gallery ───────────────────────────────────────────────────────────────
function renderImages(type, name) {
  name = (name || '').toLowerCase();
  filteredImages = allImages.filter(i => {
    if (type && type !== 'all' && i.type !== type) return false;
    if (name && !i.name.toLowerCase().includes(name)) return false;
    return true;
  });
  imgPage = 0;
  document.getElementById('gallery-count').textContent = filteredImages.length.toLocaleString() + ' images';
  renderImgPage();
}
function renderImgPage() {
  const grid = document.getElementById('gallery-grid'); grid.innerHTML = '';
  if (!filteredImages.length) { grid.innerHTML = '<div class="panel-empty">No images match the filter.</div>'; setPager('ip', imgPage, filteredImages); return; }
  const start = imgPage * PAGE_SIZE, end = Math.min(start + PAGE_SIZE, filteredImages.length);
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    const img = filteredImages[i], idx = i;
    const card = document.createElement('div'); card.className = 'gallery-item';
    card.innerHTML = `<img src="/img/${img.id}" alt="${escHtml(img.name)}" loading="lazy" onerror="this.style.opacity='.15'">
      <span class="gallery-item-type ${img.type}">${img.type === 'uploaded' ? 'upload' : 'gen'}</span>
      <button class="remove-btn" title="Move to trash">🗑</button>`;
    card.querySelector('.remove-btn').addEventListener('click', e => { e.stopPropagation(); trashImage(img.id); });
    card.addEventListener('click', () => openLightbox(idx));
    frag.appendChild(card);
  }
  grid.appendChild(frag); setPager('ip', imgPage, filteredImages);
}
async function trashImage(id) {
  const d = await api('/api/trash', { kind: 'image', id });
  if (!d.ok) return alert('Error: ' + d.error);
  allImages = allImages.filter(i => i.id !== id);
  renderImages(activeChip('#gallery-chips', 'type'), document.getElementById('gallery-query').value);
  refreshBadges(); bumpTrash();
}

// ── Audio gallery ───────────────────────────────────────────────────────────────
function renderAudio(role, q) {
  q = (q || '').toLowerCase();
  filteredAudio = allAudio.filter(a => {
    if (role && role !== 'all' && a.role !== role) return false;
    if (q && !a.name.toLowerCase().includes(q) && !(a.text || '').toLowerCase().includes(q) && !(a.conv_title || '').toLowerCase().includes(q)) return false;
    return true;
  });
  audPage = 0;
  document.getElementById('clips-count').textContent = filteredAudio.length.toLocaleString() + ' clips';
  renderAudPage();
}
function renderAudPage() {
  const list = document.getElementById('clips-roll'); list.innerHTML = '';
  if (!filteredAudio.length) { list.innerHTML = '<div class="panel-empty">No audio matches the filter.</div>'; setPager('cp', audPage, filteredAudio); return; }
  const start = audPage * PAGE_SIZE, end = Math.min(start + PAGE_SIZE, filteredAudio.length);
  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) {
    const a = filteredAudio[i];
    const row = document.createElement('div'); row.className = 'clip-row';
    const roleLabel = a.role === 'user' ? 'You' : a.role === 'assistant' ? 'ChatGPT' : '·';
    row.innerHTML = `
      <div class="clip-meta">
        <div class="clip-line1">
          <span class="clip-who ${a.role || ''}">${roleLabel}</span>
          ${a.conv_id ? `<span class="clip-origin" title="${escHtml(a.conv_title)}">${escHtml(a.conv_title || 'conversation')}</span>` : `<span class="muted" style="font-size:11px">${escHtml(a.name)}</span>`}
        </div>
        ${a.text ? `<div class="clip-text">${escHtml(a.text)}</div>` : `<div class="clip-text muted">${escHtml(a.name)}</div>`}
      </div>
      ${audioPlayer(null, a.id)}
      <button class="remove-btn" title="Move to trash">🗑</button>`;
    const conv = row.querySelector('.clip-origin');
    if (conv && a.conv_id) conv.addEventListener('click', () => { switchTab('conv'); openConv(a.conv_id); });
    row.querySelector('.remove-btn').addEventListener('click', () => trashAudio(a.id));
    frag.appendChild(row);
  }
  list.appendChild(frag); wireAudioPlayers(list); setPager('cp', audPage, filteredAudio);
}
async function trashAudio(id) {
  const d = await api('/api/trash', { kind: 'audio', id });
  if (!d.ok) return alert('Error: ' + d.error);
  allAudio = allAudio.filter(a => a.id !== id);
  renderAudio(activeChip('#clips-chips', 'role'), document.getElementById('clips-query').value);
  refreshBadges(); bumpTrash();
}

// ── Projects ────────────────────────────────────────────────────────────────────
function renderProjects() {
  const wrap = document.getElementById('projects-wrap'); wrap.innerHTML = '';
  if (!projects.length) { wrap.innerHTML = '<div class="panel-empty">No projects or custom GPTs found in this export.</div>'; return; }
  projects.forEach(p => {
    const card = document.createElement('div'); card.className = 'gizmo-card';
    const nameHtml = p.name
      ? escHtml(p.name)
      : p.hint
        ? `<span class="gizmo-hint">${escHtml(p.hint)}</span>`
        : `<span class="gizmo-hint">${escHtml(shortGizmo(p.id))}</span>`;
    card.innerHTML = `
      <span class="gizmo-kind ${p.kind}">${p.kind === 'project' ? 'Project' : 'Custom GPT'}</span>
      <div class="gizmo-name">${nameHtml}</div>
      <div class="gizmo-id">${escHtml(p.id)}</div>
      <div class="gizmo-actions">
        <button class="ctrl-btn btn-open">open ${p.count} chat${p.count !== 1 ? 's' : ''}</button>
        <button class="ctrl-btn btn-name">✎ name</button>
        <button class="ctrl-btn btn-tag-proj" title="Tag all conversations in this project">🏷</button>
        <span class="gizmo-count">${p.count}</span>
      </div>`;
    card.querySelector('.btn-open').addEventListener('click', () => {
      document.getElementById('pick-project').value = p.id; switchTab('conv'); applyFilters();
      if (filteredConversations.length > 0) openConv(filteredConversations[0].id);
    });
    card.querySelector('.btn-tag-proj').addEventListener('click', e => {
      e.stopPropagation();
      const pop = document.getElementById('label-popup');
      if (pop.classList.contains('hidden')) openTagPopover({ type: 'project', gizmo: p.id }, e.currentTarget);
      else closeTagPopover();
    });
    card.querySelector('.btn-name').addEventListener('click', async () => {
      const name = prompt('Name this ' + (p.kind === 'project' ? 'project' : 'GPT') + ':', p.name || '');
      if (name === null) return;
      const d = await api('/api/project/name', { id: p.id, name });
      if (!d.ok) return alert('Error: ' + d.error);
      p.name = name.trim();
      renderProjects(); buildProjectFilter();
    });
    wrap.appendChild(card);
  });
}

// ── Trash ───────────────────────────────────────────────────────────────────────
let trashData = { conversations: [], messages: [], images: [], audio: [], total: 0 };
async function loadTrash() {
  trashData = await api('/api/trash');
  document.getElementById('tab-trash-count').textContent = trashData.total || 0;
  document.getElementById('trash-tally').textContent = (trashData.total || 0) + ' items';
  renderTrash();
}
function renderTrash() {
  const list = document.getElementById('trash-roll'); list.innerHTML = '';
  const items = trashData[trashSection] || [];
  if (!items.length) { list.innerHTML = `<div class="bin-empty">Nothing in ${trashSection} trash.</div>`; return; }
  items.forEach(it => {
    const el = document.createElement('div'); el.className = 'discarded';
    if (trashSection === 'conversations') {
      el.innerHTML = `<div class="discarded-info"><div class="discarded-title">${escHtml(it.title)}</div><div class="discarded-meta">${it.create_time ? fmtDate(it.create_time) : ''}</div></div><button class="recover-btn">♻ Restore</button>`;
      el.querySelector('.recover-btn').addEventListener('click', () => restore({ kind: 'conversation', id: it.id }));
    } else if (trashSection === 'messages') {
      el.innerHTML = `<div class="discarded-info"><div class="discarded-title">message in "${escHtml(it.conv_title)}"</div><div class="discarded-meta">${escHtml(it.node_id)}</div></div><button class="recover-btn">♻ Restore</button>`;
      el.querySelector('.recover-btn').addEventListener('click', () => restore({ kind: 'message', cid: it.conv_id, node: it.node_id }));
    } else if (trashSection === 'images') {
      el.innerHTML = `${it.id != null ? `<img src="/img/${it.id}" onerror="this.style.display='none'">` : ''}<div class="discarded-info"><div class="discarded-title">${escHtml(it.name)}</div><div class="discarded-meta">image</div></div><button class="recover-btn">♻ Restore</button>`;
      el.querySelector('.recover-btn').addEventListener('click', () => restore({ kind: 'image', path: it.path }));
    } else {
      el.innerHTML = `<div class="discarded-info"><div class="discarded-title">${escHtml(it.name)}</div><div class="discarded-meta">audio</div></div>${it.id != null ? audioPlayer(null, it.id) : ''}<button class="recover-btn">♻ Restore</button>`;
      el.querySelector('.recover-btn').addEventListener('click', () => restore({ kind: 'audio', path: it.path }));
    }
    list.appendChild(el);
  });
  wireAudioPlayers(list);
}
async function restore(body) {
  const d = await api('/api/restore', body);
  if (!d.ok) return alert('Error: ' + d.error);
  if (body.kind === 'conversation') allConversations = await api('/api/conversations');
  if (body.kind === 'image') allImages = await api('/api/images');
  if (body.kind === 'audio') allAudio = await api('/api/audio');
  applyFilters();
  if (document.getElementById('images-panel').classList.contains('active')) renderImages(activeChip('#gallery-chips', 'type'), document.getElementById('gallery-query').value);
  if (document.getElementById('audio-tab').classList.contains('active')) renderAudio(activeChip('#clips-chips', 'role'), document.getElementById('clips-query').value);
  await loadTrash(); refreshBadges();
}
async function emptyTrash() {
  if (!trashData.total) return alert('Trash is already empty.');
  if (!confirm(`Permanently clear ${trashData.total} trashed item(s)? Items return to their normal views (nothing is deleted from disk).`)) return;
  const d = await api('/api/trash/empty', {});
  if (!d.ok) return alert('Error: ' + d.error);
  allConversations = await api('/api/conversations');
  allImages = await api('/api/images');
  allAudio = await api('/api/audio');
  applyFilters(); renderImages('all', document.getElementById('gallery-query').value);
  renderAudio('all', document.getElementById('clips-query').value);
  await loadTrash(); refreshBadges();
}

// ── Lightbox / zoom ─────────────────────────────────────────────────────────────
let lightboxIndex = 0;
function openLightbox(idx) { lightboxIndex = idx; showLightboxFrame(); document.getElementById('zoom').classList.add('open'); }
function openLightboxByUrl(url) {
  const idx = filteredImages.findIndex(i => `/img/${i.id}` === url);
  if (idx >= 0) return openLightbox(idx);
  document.getElementById('zoom-photo').src = url; document.getElementById('zoom-link').href = url;
  document.getElementById('zoom-caption').textContent = '';
  document.getElementById('zoom-nav').style.visibility = 'hidden';
  document.getElementById('zoom').classList.add('open');
}
function showLightboxFrame() {
  const img = filteredImages[lightboxIndex]; if (!img) return;
  const src = `/img/${img.id}`;
  document.getElementById('zoom-photo').src = src; document.getElementById('zoom-link').href = src;
  document.getElementById('zoom-nav').style.visibility = '';
  document.getElementById('zoom-caption').textContent = `${img.name} · ${img.type} · ${lightboxIndex + 1} / ${filteredImages.length}`;
}
function lightboxNav(d) { if (!filteredImages.length) return; lightboxIndex = (lightboxIndex + d + filteredImages.length) % filteredImages.length; showLightboxFrame(); }
function closeLightbox() { document.getElementById('zoom').classList.remove('open'); document.getElementById('zoom-photo').src = ''; }

// ── Pagination helpers ────────────────────────────────────────────────────────
function lastPage(arr) { return Math.max(0, Math.ceil(arr.length / PAGE_SIZE) - 1); }
function clampPage(n, arr) { return Math.max(0, Math.min(n, lastPage(arr))); }
function wirePager(prefix, getPage, setPage, getLast) {
  document.getElementById(prefix + '-first').addEventListener('click', () => setPage(0));
  document.getElementById(prefix + '-prev').addEventListener('click', () => setPage(getPage() - 1));
  document.getElementById(prefix + '-next').addEventListener('click', () => setPage(getPage() + 1));
  document.getElementById(prefix + '-last').addEventListener('click', () => setPage(getLast()));
}
function setPager(prefix, page, arr) {
  const last = lastPage(arr), total = Math.ceil(arr.length / PAGE_SIZE), show = arr.length > 0;
  const pg = document.getElementById((prefix === 'ip' ? 'gallery' : 'clips') + '-pager');
  pg.style.display = show ? 'flex' : 'none';
  document.getElementById(prefix + '-info').textContent = show ? `${page + 1} / ${total}` : '';
  document.getElementById(prefix + '-first').disabled = page === 0;
  document.getElementById(prefix + '-prev').disabled = page === 0;
  document.getElementById(prefix + '-next').disabled = page >= last;
  document.getElementById(prefix + '-last').disabled = page >= last;
}

// ── Utils ───────────────────────────────────────────────────────────────────────
function setActiveChip(scope, btn) { document.querySelectorAll(scope + ' .type-chip').forEach(x => x.classList.remove('active')); btn.classList.add('active'); }
function activeChip(scope, attr) { const b = document.querySelector(scope + ' .type-chip.active'); return b ? b.dataset[attr] : 'all'; }
function shortGizmo(id) { return id ? (id.startsWith('g-p-') ? 'Project ' + id.slice(4, 12) : 'GPT ' + id.slice(2, 10)) : ''; }
function showImgDebug(img) {
  const wrap = img.parentElement, ptr = wrap ? (wrap.dataset.ptr || '') : '';
  const clean = ptr.replace(/^(sediment|file-service):\/\//, '');
  const el = document.createElement('div'); el.className = 'media-missing';
  el.innerHTML = `<span class="id-label">🖼 not in export</span><span class="id-val">${escHtml(clean)}</span><span class="id-hint">click to copy pointer ID</span>`;
  el.addEventListener('click', () => navigator.clipboard.writeText(ptr).then(() => { el.classList.add('copied'); el.querySelector('.id-hint').textContent = '✓ copied'; }));
  wrap.replaceWith(el);
}
function applyTheme(t) { document.documentElement.setAttribute('data-theme', t); }
function escHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function hl(html, q) { if (!q || q.length < 2) return html; try { return html.replace(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<mark>$1</mark>'); } catch { return html; } }
function fmtDate(ts, long = false) {
  const d = new Date(ts * 1000);
  return long ? d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}
function fmtTime(s) { if (!isFinite(s)) return '0:00'; s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

checkAndBoot();
