import { apiRequest, copyToClipboard, getApiUrl } from '../api.js';
import { escapeHtml, formatDuration, sourceIcon } from '../icons.js';

/**
 * Simple, Standard Videos Grid (clean 9:16 vertical cards, direct Download & Copy).
 */
export function createFeedView(ctx) {
  const filters = { sort: 'latest', processed: 'all', search: '', page: 1 };
  let videos = [];
  let total = 0;
  let refreshTimer = null;

  function stopRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  async function load() {
    stopRefresh();
    const container = document.getElementById('view-feed');
    const params = new URLSearchParams({
      mode: 'feed',
      sort: filters.sort,
      processed: filters.processed,
      search: filters.search,
      page: String(filters.page),
      limit: '24',
    });

    try {
      const data = await apiRequest(`/api/videos?${params.toString()}`);
      videos = data.videos || [];
      total = data.pagination?.total || 0;
      render(container);

      // Auto-refresh every 2.5s while any video is actively auto-downloading so badges flip to ✓ Downloaded live
      const anyActive = videos.some((v) => v.latestDownload && (v.latestDownload.status === 'queued' || v.latestDownload.status === 'downloading'));
      if (anyActive && ctx.state.currentView === 'feed') {
        refreshTimer = setTimeout(() => load(), 2500);
      }
    } catch (err) {
      container.innerHTML = `<div class="card empty-state"><h3>Failed to load videos</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function render(container) {
    const activeTotal = ctx.state.discoveryStatus?.counts?.totalVideos ?? total;
    const clearedTotal = ctx.state.discoveryStatus?.counts?.clearedVideos ?? 0;
    const hasCurrentToClear = filters.processed !== 'cleared' && total > 0;

    container.innerHTML = `
      <div class="card filters-bar">
        <input id="feedSearch" class="input" type="search" placeholder="Search title or caption…" value="${escapeHtml(filters.search)}">
        <select id="feedSort" class="select">
          <option value="latest" ${filters.sort === 'latest' ? 'selected' : ''}>Latest</option>
          <option value="relevant" ${filters.sort === 'relevant' ? 'selected' : ''}>Most Relevant</option>
          <option value="published" ${filters.sort === 'published' ? 'selected' : ''}>Recently Published</option>
        </select>
        <select id="feedProcessed" class="select">
          <option value="all" ${filters.processed === 'all' ? 'selected' : ''}>Current Batch (${activeTotal})</option>
          <option value="unprocessed" ${filters.processed === 'unprocessed' ? 'selected' : ''}>Not Downloaded</option>
          <option value="processed" ${filters.processed === 'processed' ? 'selected' : ''}>Downloaded / Posted</option>
          <option value="cleared" ${filters.processed === 'cleared' ? 'selected' : ''}>Cleared Archive (${clearedTotal})</option>
        </select>
        ${hasCurrentToClear ? `<button type="button" class="btn btn-danger" id="feedClearBtn">Clear Current</button>` : ''}
        <button type="button" class="btn btn-primary" id="feedDiscoverBtn">${(activeTotal > 0 || clearedTotal > 0) ? 'Discover More' : 'Discover 20'}</button>
      </div>

      ${videos.length === 0 ? `
        <div class="card empty-state">
          <h3>${filters.processed === 'cleared' ? 'No cleared videos in archive' : 'No current videos'}</h3>
          <p>${filters.processed === 'cleared'
            ? 'Previous batches you clear appear here so they stay separate from newly discovered videos.'
            : 'Click <strong>Discover 20</strong> to fetch EU &amp; US vertical comedy shorts (10s–40s).'}</p>
          ${filters.processed === 'cleared' ? '' : `<button type="button" class="btn btn-primary" id="feedEmptyDiscoverBtn">${clearedTotal > 0 ? 'Discover More (20 New)' : 'Discover 20'}</button>`}
        </div>
      ` : `
        <div class="feed-grid">
          ${videos.map(renderCard).join('')}
        </div>
      `}
    `;

    bindEvents(container);
  }

  function renderCard(v) {
    const origCap = (v.captions || []).find((c) => c.sourceType === 'original')?.content || v.description || v.title;
    const completedDl = v.latestDownload?.status === 'completed' ? v.latestDownload : null;
    const activeDl = v.latestDownload && (v.latestDownload.status === 'queued' || v.latestDownload.status === 'downloading') ? v.latestDownload : null;
    const isDownloaded = Boolean(completedDl || v.status === 'downloaded');
    return `
      <article class="card feed-card" data-video-id="${escapeHtml(v.id)}">
        <div class="feed-thumb">
          ${v.thumbnailUrl
            ? `<img src="${escapeHtml(v.thumbnailUrl)}" alt="${escapeHtml(v.title)}" loading="lazy">`
            : `<div class="media-placeholder">${sourceIcon(v.sourceType, 26)}</div>`}
          <div class="media-overlay-top">
            <span class="badge badge-blue" style="background:rgba(255,255,255,0.92)">${v.width && v.height ? `${v.width}×${v.height}` : '9:16'}</span>
            ${isDownloaded
              ? `<span class="badge badge-green" style="background:rgba(236,253,245,0.94)">✓ Downloaded</span>`
              : activeDl
                ? `<span class="badge badge-purple" style="background:rgba(255,255,255,0.94)">Downloading ${activeDl.progressPct}%</span>`
                : ''}
          </div>
          ${v.durationSec ? `<span class="duration-pill">${formatDuration(v.durationSec)}</span>` : ''}
        </div>
        <div class="feed-body">
          <h3 class="feed-title">${escapeHtml(v.title)}</h3>
          <p class="feed-caption" title="${escapeHtml(origCap)}">${escapeHtml(origCap)}</p>
          <div class="feed-actions">
            ${completedDl?.downloadUrl
              ? `<a class="btn btn-sm btn-success" href="${escapeHtml(getApiUrl(completedDl.downloadUrl))}" download>✓ Downloaded</a>`
              : activeDl
                ? `<button type="button" class="btn btn-sm" disabled>Downloading…</button>`
                : `<button type="button" class="btn btn-sm btn-primary" data-act="download">Download</button>`}
            <button type="button" class="btn btn-sm" data-act="copy">Copy</button>
            <button type="button" class="btn btn-sm" data-act="open">Open</button>
            ${filters.processed === 'cleared' ? `<button type="button" class="btn btn-sm" data-act="restore">Restore</button>` : ''}
          </div>
        </div>
      </article>
    `;
  }

  function bindEvents(container) {
    container.querySelector('#feedSort')?.addEventListener('change', (e) => { filters.sort = e.target.value; load(); });
    container.querySelector('#feedProcessed')?.addEventListener('change', (e) => { filters.processed = e.target.value; load(); });
    let t = null;
    container.querySelector('#feedSearch')?.addEventListener('input', (e) => {
      clearTimeout(t);
      t = setTimeout(() => { filters.search = e.target.value; load(); }, 280);
    });
    container.querySelector('#feedDiscoverBtn')?.addEventListener('click', () => ctx.runDiscoveryNow('', { discoverMore: (ctx.state.discoveryStatus?.counts?.totalVideos || 0) > 0 || (ctx.state.discoveryStatus?.counts?.clearedVideos || 0) > 0 }));
    container.querySelector('#feedEmptyDiscoverBtn')?.addEventListener('click', () => ctx.runDiscoveryNow('', { discoverMore: (ctx.state.discoveryStatus?.counts?.clearedVideos || 0) > 0 }));
    container.querySelector('#feedClearBtn')?.addEventListener('click', () => {
      if (window.confirm('Clear all current videos from Queue & Videos so new discoveries appear separately?\n\nYour downloaded MP4 files in video_store and duplicate protection stay intact.')) {
        ctx.clearCurrentVideos('current');
      }
    });

    container.querySelectorAll('.feed-card').forEach((card) => {
      const videoId = card.dataset.videoId;
      const video = videos.find((v) => v.id === videoId);
      if (!video) return;

      card.querySelector('[data-act="open"]')?.addEventListener('click', () => ctx.openVideoInWorkflow(videoId));
      card.querySelector('[data-act="restore"]')?.addEventListener('click', async () => {
        if (!ctx.state.user) return ctx.openAuthModal('login');
        try {
          await apiRequest(`/api/videos/${encodeURIComponent(videoId)}/hide`, { method: 'POST', body: { hidden: false } });
          ctx.toast('Restored video back to Current Batch.', 'ok');
          await ctx.refreshGlobalStatus();
          load();
        } catch (err) {
          ctx.toast(err.message, 'err');
        }
      });
      card.querySelector('[data-act="copy"]')?.addEventListener('click', async () => {
        const cap = (video.captions || []).find((c) => c.sourceType === 'original')?.content || video.description || video.title;
        const res = await copyToClipboard(cap);
        ctx.toast(res.ok ? 'Caption copied.' : res.error, res.ok ? 'ok' : 'err');
      });
      card.querySelector('[data-act="download"]')?.addEventListener('click', async (e) => {
        if (!ctx.state.user) return ctx.openAuthModal('login');
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Saving…';
        try {
          const res = await apiRequest(`/api/videos/${encodeURIComponent(videoId)}/download`, { method: 'POST', body: {} });
          if (res.reused && res.download.status === 'completed') {
            ctx.toast('Already saved locally — duplicate prevented.', 'ok');
            load();
            return;
          }
          const dlId = res.download.id;
          const poll = setInterval(async () => {
            try {
              const st = await apiRequest(`/api/downloads/${encodeURIComponent(dlId)}`);
              if (st.download.status === 'completed') {
                clearInterval(poll);
                ctx.toast(`Saved locally: ${st.download.fileName}`, 'ok');
                load();
              } else if (st.download.status === 'failed' || st.download.status === 'cancelled') {
                clearInterval(poll);
                ctx.toast(st.download.errorMessage || 'Download failed.', 'err');
                load();
              } else {
                btn.textContent = `${st.download.progressPct}%`;
              }
            } catch {
              clearInterval(poll);
            }
          }, 1000);
        } catch (err) {
          ctx.toast(err.message, 'err');
          btn.disabled = false;
          btn.textContent = 'Download';
        }
      });
    });
  }

  return { load };
}
