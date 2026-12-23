import { apiRequest, getApiUrl } from '../api.js';
import { escapeHtml, formatBytes } from '../icons.js';

/**
 * Clean, Minimal Settings View:
 * Local downloads folder, direct URL / RSS feed input, schedule (20/cycle), and optional AI key.
 */
export function createSourcesView(ctx) {
  async function load() {
    const container = document.getElementById('view-sources');
    try {
      const [srcRes, statusRes] = await Promise.all([
        apiRequest('/api/sources'),
        apiRequest('/api/discovery/status'),
      ]);
      const adminOv = ctx.state.user?.role === 'admin'
        ? await apiRequest('/api/admin/overview').catch(() => null)
        : null;
      render(container, srcRes.sources || [], statusRes, adminOv);
    } catch (err) {
      container.innerHTML = `<div class="card empty-state"><h3>Could not load settings</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function render(container, sources, status, adminOv) {
    const sched = adminOv?.scheduler || status.scheduler || {};
    const ai = adminOv?.ai || status.ai || {};

    container.innerHTML = `
      <div class="settings-grid">
        <!-- Local Downloads & Schedule -->
        <div class="card card-pad">
          <h3 style="margin:0 0 10px;font-size:15.5px">Local Downloads</h3>
          <p style="margin:0 0 12px;font-size:13px;color:var(--text-secondary)">
            Folder: <code>${escapeHtml(status.downloadsDir || 'downloads/')}</code><br>
            Saved: <strong>${status.counts?.downloadedVideos || 0}</strong> file(s) (${formatBytes(status.counts?.downloadedBytes || 0)})
          </p>

          ${adminOv ? `
            <form id="schedulerForm" style="padding-top:12px;border-top:1px solid var(--border-subtle)">
              <div class="form-group">
                <label style="display:flex;align-items:center;gap:8px">
                  <input type="checkbox" name="enabled" ${sched.enabled ? 'checked' : ''}> Auto-discover on schedule
                </label>
              </div>
              <div class="form-row">
                <div class="form-group">
                  <label>Interval (min)</label>
                  <input class="input" type="number" name="intervalMinutes" min="5" max="1440" value="${sched.intervalMinutes || 60}">
                </div>
                <div class="form-group">
                  <label>Videos per batch</label>
                  <input class="input" type="number" name="videosPerCycle" min="1" max="50" value="${sched.videosPerCycle || 20}">
                </div>
              </div>
              <button type="submit" class="btn btn-sm btn-primary">Save Schedule</button>
            </form>
          ` : ''}
        </div>

        <!-- Direct URL Import -->
        <div class="card card-pad">
          <h3 style="margin:0 0 10px;font-size:15.5px">Import Direct Video URL</h3>
          <form id="directImportForm">
            <div class="form-group">
              <label>Direct MP4 / WebM URL *</label>
              <input class="input" type="url" name="url" required placeholder="https://example.com/funny-clip.mp4">
            </div>
            <div class="form-group">
              <label>Title (optional)</label>
              <input class="input" name="title" placeholder="Clip title">
            </div>
            <div class="form-group">
              <label>Caption (optional)</label>
              <input class="input" name="description" placeholder="Caption to copy">
            </div>
            <button type="submit" class="btn btn-sm btn-primary">Add to Queue</button>
          </form>
        </div>

        <!-- RSS Video Feeds -->
        <div class="card card-pad">
          <h3 style="margin:0 0 10px;font-size:15.5px">Custom RSS Video Feeds</h3>
          <form id="addFeedForm" style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px">
            <input class="input" name="name" placeholder="Feed name" required>
            <input class="input" type="url" name="url" placeholder="https://example.com/videos.rss" required>
            <div><button type="submit" class="btn btn-sm btn-primary">Add Feed</button></div>
          </form>
          ${sources.length ? `
            <div class="data-table-wrap">
              <table class="data-table">
                <tbody>
                  ${sources.map((s) => `
                    <tr>
                      <td><strong>${escapeHtml(s.name)}</strong></td>
                      <td style="text-align:right"><button type="button" class="btn btn-sm btn-danger" data-del-src="${escapeHtml(s.id)}">Remove</button></td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          ` : `<p style="margin:0;font-size:12.5px;color:var(--text-muted)">No custom feeds added (built-in EU/US open discovery is active).</p>`}
        </div>

        <!-- Optional AI Key -->
        ${adminOv ? `
          <form class="card card-pad" id="aiSettingsForm">
            <h3 style="margin:0 0 10px;font-size:15.5px">AI Caption Provider (Optional)</h3>
            <div class="form-row">
              <div class="form-group">
                <label>Provider</label>
                <select class="select" name="provider">
                  <option value="none" ${ai.provider === 'none' ? 'selected' : ''}>None</option>
                  <option value="openai" ${ai.provider === 'openai' ? 'selected' : ''}>OpenAI</option>
                  <option value="gemini" ${ai.provider === 'gemini' ? 'selected' : ''}>Google Gemini</option>
                </select>
              </div>
              <div class="form-group">
                <label>Model</label>
                <input class="input" name="model" value="${escapeHtml(ai.model || 'gpt-4o-mini')}">
              </div>
            </div>
            <div class="form-group">
              <label>OpenAI Key ${ai.credentials?.openai_api_key?.configured ? '<span class="badge badge-green">saved</span>' : ''}</label>
              <input class="input" type="password" name="openaiApiKey" placeholder="sk-..." autocomplete="off">
            </div>
            <div class="form-group">
              <label>Gemini Key ${ai.credentials?.gemini_api_key?.configured ? '<span class="badge badge-green">saved</span>' : ''}</label>
              <input class="input" type="password" name="geminiApiKey" placeholder="AIza..." autocomplete="off">
            </div>
            <button type="submit" class="btn btn-sm btn-primary">Save AI Key</button>
          </form>
        ` : ''}
      </div>

      ${adminOv && (adminOv.recentDownloads || []).length ? `
        <div class="card card-pad" style="margin-top:16px">
          <h3 style="margin:0 0 10px;font-size:15.5px">Recently Saved Files</h3>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Title</th><th>File</th><th>Size</th><th></th></tr></thead>
              <tbody>
                ${adminOv.recentDownloads.slice(0, 10).map((d) => `
                  <tr>
                    <td>${escapeHtml(d.title)}</td>
                    <td><code>${escapeHtml(d.file_name || '')}</code></td>
                    <td>${formatBytes(d.file_size_bytes)}</td>
                    <td style="text-align:right"><a class="btn btn-sm btn-success" href="${escapeHtml(getApiUrl(`/api/downloads/${d.id}/file`))}" download>Save Copy</a></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      ` : ''}
    `;

    bindEvents(container);
  }

  function bindEvents(container) {
    container.querySelector('#directImportForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ctx.state.user) return ctx.openAuthModal('login');
      const fd = new FormData(e.target);
      try {
        const res = await apiRequest('/api/videos/import', {
          method: 'POST',
          body: { url: fd.get('url'), title: fd.get('title'), description: fd.get('description') },
        });
        ctx.toast('Added to Queue.', 'ok');
        ctx.openVideoInWorkflow(res.video.id);
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    });

    container.querySelector('#addFeedForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ctx.state.user) return ctx.openAuthModal('login');
      const fd = new FormData(e.target);
      try {
        await apiRequest('/api/sources', { method: 'POST', body: { name: fd.get('name'), url: fd.get('url') } });
        ctx.toast('Feed saved.', 'ok');
        load();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    });

    container.querySelectorAll('[data-del-src]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await apiRequest(`/api/sources/${encodeURIComponent(btn.dataset.delSrc)}`, { method: 'DELETE' });
        ctx.toast('Feed removed.', 'info');
        load();
      });
    });

    container.querySelector('#schedulerForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await apiRequest('/api/admin/settings/scheduler', {
        method: 'PUT',
        body: {
          enabled: e.target.querySelector('[name="enabled"]').checked,
          intervalMinutes: Number(fd.get('intervalMinutes')),
          videosPerCycle: Number(fd.get('videosPerCycle')),
        },
      });
      ctx.toast('Schedule saved.', 'ok');
      load();
    });

    container.querySelector('#aiSettingsForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await apiRequest('/api/admin/settings/ai', {
        method: 'PUT',
        body: {
          provider: fd.get('provider'),
          model: fd.get('model'),
          openaiApiKey: fd.get('openaiApiKey'),
          geminiApiKey: fd.get('geminiApiKey'),
        },
      });
      ctx.toast('AI settings saved.', 'ok');
      load();
    });
  }

  return { load };
}
