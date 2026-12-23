import { apiRequest, setCsrfToken } from './api.js';
import { escapeHtml } from './icons.js';
import { createWorkflowView } from './views/workflow.js';
import { createFeedView } from './views/feed.js';
import { createSourcesView } from './views/sources.js';
import { showAddSourceModal, showAuthModal } from './views/modals.js';

const state = {
  user: null,
  hasUsers: true,
  preferences: null,
  categories: [],
  discoveryStatus: null,
  lastSeedContext: null,
  currentView: 'workflow',
  isDiscovering: false,
};

const ctx = {
  state,
  toast,
  navigate,
  refreshGlobalStatus,
  runDiscoveryNow,
  clearCurrentVideos,
  openVideoInWorkflow,
  openAuthModal: (mode) => showAuthModal(ctx, mode),
  openAddSourceModal: () => showAddSourceModal(ctx),
  onAuthenticated,
};

const workflowView = createWorkflowView(ctx);
const feedView = createFeedView(ctx);
const sourcesView = createSourcesView(ctx);

function toast(message, kind = 'info') {
  const stack = document.getElementById('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function navigate(viewName) {
  state.currentView = viewName;
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `view-${viewName}`);
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  if (viewName !== 'workflow') workflowView.stop();
  if (viewName === 'workflow') workflowView.load();
  else if (viewName === 'feed') feedView.load();
  else if (viewName === 'sources') sourcesView.load();
}

function openVideoInWorkflow(videoId) {
  state.currentView = 'workflow';
  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== 'view-workflow');
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === 'workflow');
  });
  workflowView.load(videoId);
}

function onAuthenticated(data) {
  state.user = data.user || null;
  state.hasUsers = true;
  state.preferences = data.preferences || null;
  setCsrfToken(data.csrfToken || null);
  updateHeaderAuthUi();
  refreshGlobalStatus();
  navigate(state.currentView);
}

function updateHeaderAuthUi() {
  const avatar = document.getElementById('userAvatar');
  const label = document.getElementById('userLabel');
  const header = document.getElementById('profileMenuHeader');
  const body = document.getElementById('profileMenuBody');

  if (state.user) {
    avatar.textContent = (state.user.username || 'U').slice(0, 1).toUpperCase();
    label.textContent = state.user.username;
    header.innerHTML = `<strong>${escapeHtml(state.user.username)}</strong>`;
    body.innerHTML = `
      <button type="button" class="menu-item" id="menuSettingsBtn">Settings</button>
      <button type="button" class="menu-item danger" id="menuLogoutBtn">Sign Out</button>
    `;
    body.querySelector('#menuSettingsBtn')?.addEventListener('click', () => { closeDropdowns(); navigate('sources'); });
    body.querySelector('#menuLogoutBtn')?.addEventListener('click', async () => {
      closeDropdowns();
      try { await apiRequest('/api/auth/logout', { method: 'POST', body: {} }); } catch {}
      state.user = null;
      setCsrfToken(null);
      updateHeaderAuthUi();
      toast('Signed out.', 'info');
      navigate('workflow');
    });
  } else {
    avatar.textContent = '?';
    label.textContent = 'Sign in';
    header.innerHTML = `<strong>Account</strong>`;
    body.innerHTML = `
      <button type="button" class="menu-item" id="menuLoginBtn">Sign In</button>
      <button type="button" class="menu-item" id="menuRegisterBtn">Create Account</button>
    `;
    body.querySelector('#menuLoginBtn')?.addEventListener('click', () => { closeDropdowns(); showAuthModal(ctx, 'login'); });
    body.querySelector('#menuRegisterBtn')?.addEventListener('click', () => { closeDropdowns(); showAuthModal(ctx, 'register'); });
  }
}

async function refreshGlobalStatus() {
  const banner = document.getElementById('globalBanner');
  try {
    const st = await apiRequest('/api/discovery/status');
    state.discoveryStatus = st;

    if (!state.user && state.hasUsers === false) {
      banner.className = 'global-banner';
      banner.innerHTML = `
        <span>Create your local account to discover and save videos to <code>${escapeHtml(st.downloadsDir)}</code>.</span>
        <button type="button" class="btn btn-sm btn-primary" id="bannerSetupBtn">Create Account</button>
      `;
      banner.querySelector('#bannerSetupBtn')?.addEventListener('click', () => showAuthModal(ctx, 'register'));
    } else {
      banner.classList.add('hidden');
    }
  } catch {
    banner.className = 'global-banner warn';
    banner.innerHTML = `<span>Backend offline. Start it with <code>cd backend &amp;&amp; npm start</code>.</span>`;
  }
}

async function clearCurrentVideos(scope = 'current') {
  if (!state.user) {
    toast('Sign in first to manage your video queue.', 'warn');
    showAuthModal(ctx, 'login');
    return false;
  }
  try {
    const res = await apiRequest('/api/videos/clear', {
      method: 'POST',
      body: { scope },
    });
    const count = Number(res.clearedCount || 0);
    toast(
      count > 0
        ? `Cleared ${count} current video(s) to Archive — ready to sync fresh new clips (saved files & duplicate checks kept).`
        : 'No active videos to clear.',
      count > 0 ? 'ok' : 'info',
    );
    await refreshGlobalStatus();
    if (state.currentView === 'workflow') workflowView.load();
    if (state.currentView === 'feed') feedView.load();
    return true;
  } catch (err) {
    toast(err.message, 'err');
    return false;
  }
}

async function runDiscoveryNow(query = '', { discoverMore = false } = {}) {
  if (!state.user) {
    toast('Sign in first to discover and download videos.', 'warn');
    showAuthModal(ctx, 'login');
    return;
  }
  if (state.isDiscovering) return;

  state.isDiscovering = true;
  if (state.currentView === 'workflow') workflowView.load();

  let firstNewVideoId = null;
  try {
    const res = await apiRequest('/api/discovery/run', {
      method: 'POST',
      body: {
        query: String(query || '').trim(),
        discoverMore: Boolean(discoverMore),
        maxVideos: 100,
        autoDownload: true,
      },
    });
    state.lastSeedContext = res.seedContext || null;
    firstNewVideoId = res.discoveredVideoIds?.[0] || null;
    const dlNote = res.autoDownloadedCount > 0 ? ` · auto-downloading ${res.autoDownloadedCount} to video_store` : '';
    toast(
      `Synced ${res.discoveredCount} new video(s)${dlNote} (${res.duplicateCount} duplicates skipped).`,
      res.discoveredCount > 0 ? 'ok' : 'info',
    );
  } catch (err) {
    state.lastSeedContext = err.details?.seedContext || null;
    toast(err.message, 'err');
  } finally {
    state.isDiscovering = false;
    await refreshGlobalStatus();
    if (state.currentView === 'workflow') workflowView.load(firstNewVideoId);
    if (state.currentView === 'feed') feedView.load();
    if (state.currentView === 'sources') sourcesView.load();
  }
}

function closeDropdowns() {
  document.getElementById('profileMenu').classList.add('hidden');
  document.getElementById('profileBtn').setAttribute('aria-expanded', 'false');
}

function bindShellEvents() {
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => navigate(btn.dataset.view));
  });
  document.getElementById('brandLink')?.addEventListener('click', (e) => {
    e.preventDefault();
    navigate('workflow');
  });
  document.getElementById('profileBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('profileMenu');
    const wasHidden = menu.classList.contains('hidden');
    closeDropdowns();
    if (wasHidden) {
      menu.classList.remove('hidden');
      e.currentTarget.setAttribute('aria-expanded', 'true');
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.dropdown-wrap')) closeDropdowns();
  });
}

async function bootstrap() {
  bindShellEvents();
  try {
    const [me, catRes] = await Promise.all([
      apiRequest('/api/auth/me'),
      apiRequest('/api/categories').catch(() => ({ categories: [] })),
    ]);
    state.hasUsers = me.hasUsers;
    state.user = me.user || null;
    state.preferences = me.preferences || null;
    state.categories = catRes.categories || [];
    setCsrfToken(me.csrfToken || null);
  } catch {
    state.user = null;
  }

  updateHeaderAuthUi();
  await refreshGlobalStatus();
  navigate('workflow');
}

bootstrap();
