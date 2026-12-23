import { apiRequest } from '../api.js';
import { escapeHtml } from '../icons.js';

export function closeModal() {
  document.getElementById('modalRoot').classList.add('hidden');
  document.getElementById('modalCard').innerHTML = '';
}

function openModal(html) {
  const root = document.getElementById('modalRoot');
  const card = document.getElementById('modalCard');
  card.innerHTML = html;
  root.classList.remove('hidden');

  card.querySelector('[data-close-modal]')?.addEventListener('click', closeModal);
  root.onclick = (e) => {
    if (e.target === root) closeModal();
  };
  return card;
}

export function showAuthModal(ctx, initialMode = 'login') {
  let mode = ctx.state.hasUsers === false ? 'register' : initialMode;

  function render() {
    const card = openModal(`
      <div class="modal-header">
        <h3>${mode === 'register' ? 'Create Account' : 'Sign In'}</h3>
        <button type="button" class="text-btn" data-close-modal>Close ✕</button>
      </div>
      ${ctx.state.hasUsers === false ? `
        <div class="status-box ok" style="margin-bottom:12px">
          First-time setup: the first account registered becomes the <strong>Administrator</strong>.
        </div>
      ` : ''}
      <form id="authForm">
        ${mode === 'register' ? `
          <div class="form-group">
            <label>Email</label>
            <input class="input" type="email" name="email" required autocomplete="email">
          </div>
          <div class="form-group">
            <label>Username</label>
            <input class="input" type="text" name="username" required minlength="3" maxlength="32" autocomplete="username">
          </div>
        ` : `
          <div class="form-group">
            <label>Email or Username</label>
            <input class="input" type="text" name="identifier" required autocomplete="username">
          </div>
        `}
        <div class="form-group">
          <label>Password (min 8 characters)</label>
          <input class="input" type="password" name="password" required minlength="8" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}">
        </div>
        <div id="authError" class="status-box err hidden" style="margin-bottom:10px"></div>
        <button type="submit" class="btn btn-primary btn-cta" style="padding:11px">${mode === 'register' ? 'Create Account' : 'Sign In'}</button>
      </form>
      <div style="text-align:center;margin-top:12px;font-size:13px;color:var(--text-secondary)">
        ${mode === 'register'
          ? `Already have an account? <button type="button" class="text-btn" id="switchAuthMode">Sign in</button>`
          : `Need an account? <button type="button" class="text-btn" id="switchAuthMode">Register</button>`}
      </div>
    `);

    card.querySelector('#switchAuthMode')?.addEventListener('click', () => {
      mode = mode === 'register' ? 'login' : 'register';
      render();
    });

    card.querySelector('#authForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errBox = card.querySelector('#authError');
      errBox.classList.add('hidden');
      const fd = new FormData(e.target);
      try {
        const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
        const payload = mode === 'register'
          ? { email: fd.get('email'), username: fd.get('username'), password: fd.get('password') }
          : { identifier: fd.get('identifier'), password: fd.get('password') };
        const data = await apiRequest(endpoint, { method: 'POST', body: payload });
        ctx.onAuthenticated(data);
        closeModal();
        ctx.toast(`Signed in as ${data.user.username}.`, 'ok');
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
    });
  }

  render();
}

export function showAddSourceModal(ctx) {
  let tab = 'direct';

  function render() {
    const card = openModal(`
      <div class="modal-header">
        <h3>Add Downloadable Video or Feed</h3>
        <button type="button" class="text-btn" data-close-modal>Close ✕</button>
      </div>
      <div class="caption-tabs" style="margin-bottom:14px">
        <button type="button" class="tab-chip ${tab === 'direct' ? 'active' : ''}" data-add-tab="direct">Direct Video URL (.mp4/.webm)</button>
        <button type="button" class="tab-chip ${tab === 'rss' ? 'active' : ''}" data-add-tab="rss">RSS Video Feed</button>
      </div>
      ${tab === 'direct' ? `
        <form id="modalDirectForm">
          <div class="form-group">
            <label>Direct Video URL *</label>
            <input class="input" type="url" name="url" required placeholder="https://example.com/video.mp4">
          </div>
          <div class="form-group">
            <label>Title (optional)</label>
            <input class="input" name="title" placeholder="Video title">
          </div>
          <div class="form-group">
            <label>Caption / Description (optional)</label>
            <textarea class="textarea" name="description" style="min-height:70px" placeholder="Caption to copy when reposting"></textarea>
          </div>
          <div id="addErr" class="status-box err hidden" style="margin-bottom:10px"></div>
          <button type="submit" class="btn btn-primary btn-cta" style="padding:11px">Add &amp; Open for Download</button>
        </form>
      ` : `
        <form id="modalRssForm">
          <div class="form-group">
            <label>Feed Name *</label>
            <input class="input" name="name" required placeholder="e.g. Video Podcast Feed">
          </div>
          <div class="form-group">
            <label>RSS / Atom Feed URL *</label>
            <input class="input" type="url" name="url" required placeholder="https://example.com/feed.xml">
          </div>
          <div id="addErr" class="status-box err hidden" style="margin-bottom:10px"></div>
          <button type="submit" class="btn btn-primary btn-cta" style="padding:11px">Save Feed &amp; Discover</button>
        </form>
      `}
    `);

    card.querySelectorAll('[data-add-tab]').forEach((b) => {
      b.addEventListener('click', () => { tab = b.dataset.addTab; render(); });
    });

    card.querySelector('#modalDirectForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ctx.state.user) { closeModal(); return ctx.openAuthModal('login'); }
      const errBox = card.querySelector('#addErr');
      errBox.classList.add('hidden');
      const fd = new FormData(e.target);
      try {
        const res = await apiRequest('/api/videos/import', {
          method: 'POST',
          body: { url: fd.get('url'), title: fd.get('title'), description: fd.get('description') },
        });
        closeModal();
        ctx.toast('Video ready to download!', 'ok');
        await ctx.refreshGlobalStatus();
        ctx.openVideoInWorkflow(res.video.id);
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
    });

    card.querySelector('#modalRssForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ctx.state.user) { closeModal(); return ctx.openAuthModal('login'); }
      const errBox = card.querySelector('#addErr');
      errBox.classList.add('hidden');
      const fd = new FormData(e.target);
      try {
        await apiRequest('/api/sources', {
          method: 'POST',
          body: { name: fd.get('name'), url: fd.get('url') },
        });
        closeModal();
        ctx.toast('RSS feed saved — discovering downloadable videos…', 'ok');
        await ctx.runDiscoveryNow();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
    });
  }

  render();
}
