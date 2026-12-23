import { apiRequest, copyToClipboard, getApiUrl } from '../api.js';
import { escapeHtml, formatBytes, formatDuration } from '../icons.js';

/**
 * Clean, Organized Single-Video Download Queue:
 * Discover (20 at a time) -> Preview (9:16) -> Download to Local Folder + Copy Caption -> Next.
 */
export function createWorkflowView(ctx) {
  let queue = [];
  let currentIndex = 0;
  let selectedCaptionSource = 'original';
  let activeDownloadPoll = null;
  let downloadFeedback = null;
  let clipboardFeedback = null;
  let aiBusy = false;
  let downloadSubmitting = false;

  function stopPolling() {
    if (activeDownloadPoll) {
      clearInterval(activeDownloadPoll);
      activeDownloadPoll = null;
    }
  }

  async function loadQueue(selectVideoId = null) {
    stopPolling();
    const container = document.getElementById('view-workflow');
    if (ctx.state.isDiscovering) {
      render();
      return;
    }

    try {
      const data = await apiRequest('/api/videos?mode=queue&limit=30');
      queue = data.videos || [];

      if (selectVideoId) {
        const idx = queue.findIndex((v) => v.id === selectVideoId);
        if (idx >= 0) {
          currentIndex = idx;
        } else {
          const single = await apiRequest(`/api/videos/${encodeURIComponent(selectVideoId)}`);
          if (single?.video) {
            queue.unshift(single.video);
            currentIndex = 0;
          }
        }
      } else if (currentIndex >= queue.length) {
        currentIndex = 0;
      }

      resetCardStateForCurrent();
      render();
    } catch (err) {
      container.innerHTML = `
        <div class="card empty-state">
          <h3>Could not load queue</h3>
          <p>${escapeHtml(err.message)}</p>
          <button type="button" class="btn btn-primary" id="retryQueueBtn">Retry</button>
        </div>
      `;
      container.querySelector('#retryQueueBtn')?.addEventListener('click', () => loadQueue());
    }
  }

  function resetCardStateForCurrent() {
    stopPolling();
    downloadFeedback = null;
    clipboardFeedback = null;

    const video = queue[currentIndex];
    if (!video) return;

    const caps = video.captions || [];
    selectedCaptionSource = caps.some((c) => c.sourceType === 'original') ? 'original' : (caps[0]?.sourceType || 'original');

    const dl = video.latestDownload;
    if (dl) {
      if (dl.status === 'queued' || dl.status === 'downloading') {
        downloadFeedback = { kind: 'info', text: `Downloading (${dl.progressPct}%)…`, download: dl };
        startDownloadPolling(dl.id, video.id);
      } else if (dl.status === 'completed') {
        downloadFeedback = { kind: 'ok', text: `Saved locally (${formatBytes(dl.fileSizeBytes)})${dl.localPath ? ` → ${dl.localPath}` : ''}`, download: dl };
      } else if (dl.status === 'failed') {
        downloadFeedback = { kind: 'err', text: dl.errorMessage || 'Download failed.', download: dl };
      }
    }
  }

  function getActiveCaption(video) {
    const caps = video?.captions || [];
    return caps.find((c) => c.sourceType === selectedCaptionSource) || caps[0] || null;
  }

  function startDownloadPolling(downloadId, videoId) {
    stopPolling();
    activeDownloadPoll = setInterval(async () => {
      try {
        const res = await apiRequest(`/api/downloads/${encodeURIComponent(downloadId)}`);
        const dl = res.download;
        const vid = queue[currentIndex];
        if (!vid || vid.id !== videoId) { stopPolling(); return; }
        vid.latestDownload = dl;

        if (dl.status === 'completed') {
          stopPolling();
          downloadFeedback = { kind: 'ok', text: `Saved locally (${formatBytes(dl.fileSizeBytes)})${dl.localPath ? ` → ${dl.localPath}` : ''}`, download: dl };
          vid.status = 'downloaded';
          ctx.refreshGlobalStatus().then(() => render());
          if (dl.downloadUrl) triggerFileDownload(getApiUrl(dl.downloadUrl), dl.fileName);
        } else if (dl.status === 'failed' || dl.status === 'cancelled') {
          stopPolling();
          downloadFeedback = { kind: dl.status === 'cancelled' ? 'warn' : 'err', text: dl.errorMessage || `Download ${dl.status}.`, download: dl };
          render();
        } else {
          downloadFeedback = { kind: 'info', text: `Downloading… ${dl.progressPct}%`, download: dl };
          render();
        }
      } catch (err) {
        stopPolling();
        downloadFeedback = { kind: 'err', text: err.message, download: null };
        render();
      }
    }, 900);
  }

  function triggerFileDownload(url, fileName) {
    const a = document.createElement('a');
    a.href = url;
    if (fileName) a.download = fileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function render() {
    const container = document.getElementById('view-workflow');
    const video = queue[currentIndex];
    const seed = ctx.state.lastSeedContext;

    const counts = ctx.state.discoveryStatus?.counts || {};
    const hasCompletedBatch = ((counts.visibleDownloadedVideos ?? counts.downloadedVideos) || 0) > 0 && (counts.activeDownloads || 0) === 0;
    const hasAnyHistory = (counts.totalVideos || 0) > 0 || (counts.clearedVideos || 0) > 0;
    const discoverBtnLabel = hasAnyHistory ? 'Discover More' : 'Discover 20';

    const discoverBarHtml = `
      <form id="wfTopicDiscoverForm" class="section-bar">
        <input
          id="wfTopicInput"
          class="input"
          type="search"
          name="query"
          style="flex:1;min-width:220px"
          placeholder="Paste a TikTok link or type a funny social caption / #funny…"
        >
        <button type="submit" class="btn btn-primary" ${ctx.state.isDiscovering ? 'disabled' : ''}>
          ${ctx.state.isDiscovering ? 'Syncing 20 New…' : discoverBtnLabel}
        </button>
        ${queue.length > 0 ? `
          <button type="button" class="btn btn-danger" id="clearQueueVideosBtn" ${ctx.state.isDiscovering ? 'disabled' : ''} title="Move current batch to Cleared archive so new discoveries stay cleanly separated">
            Clear Current
          </button>
        ` : ''}
      </form>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:-4px 0 12px">
        <span style="font-size:12px;color:var(--text-secondary);font-weight:700">15–35 Social:</span>
        ${['#funny', '#pov', '#prank', '#friends', '#dating', '#college', '#gym', '#meme'].map((t) => `<button type="button" class="tab-chip" data-quick-tag="${t}">${t}</button>`).join('')}
      </div>
      ${hasCompletedBatch ? `
        <div class="status-box ok" style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <span><strong>✓ ${counts.visibleDownloadedVideos ?? counts.downloadedVideos} current video(s) downloaded</strong> to <code>video_store</code> — clear them or sync fresh discoveries.</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm" id="clearCompletedBatchBtn" ${ctx.state.isDiscovering ? 'disabled' : ''}>Clear Current (${queue.length})</button>
            <button type="button" class="btn btn-sm btn-primary" id="discoverMoreSyncBtn" ${ctx.state.isDiscovering ? 'disabled' : ''}>
              ${ctx.state.isDiscovering ? 'Syncing…' : 'Discover More (20 New)'}
            </button>
          </div>
        </div>
      ` : ''}
      ${seed ? `
        <div class="status-box" style="margin-bottom:14px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <span><strong>${escapeHtml(seed.platform || 'Link')}:</strong> ${escapeHtml(seed.title || seed.subject || '')}${seed.note ? ` — ${escapeHtml(seed.note)}` : ''}</span>
          <button type="button" class="text-btn" id="clearSeedBtn">Clear</button>
        </div>
      ` : ''}
    `;

    if (!video) {
      container.innerHTML = `
        ${discoverBarHtml}
        <div class="card empty-state">
          <h3>No clips in your queue</h3>
          <p>Click <strong>Discover 20</strong> to fetch clean, watermark-free vertical comedy shorts (10s–40s) from EU &amp; US creators.</p>
          <button type="button" class="btn btn-primary" id="emptyDiscoverBtn" ${ctx.state.isDiscovering ? 'disabled' : ''}>
            ${ctx.state.isDiscovering ? 'Discovering…' : 'Discover 20 Comedy Shorts'}
          </button>
        </div>
      `;
      bindTopEvents(container);
      container.querySelector('#emptyDiscoverBtn')?.addEventListener('click', () => ctx.runDiscoveryNow('', { discoverMore: hasAnyHistory }));
      return;
    }

    const activeCap = getActiveCaption(video);
    const textareaEl = container.querySelector('#captionEditor');
    const preservedText = textareaEl && textareaEl.dataset.videoId === video.id && textareaEl.dataset.capId === (activeCap?.id || '')
      ? textareaEl.value
      : (activeCap?.content || video.description || video.title || '');
    const hasAi = (video.captions || []).some((c) => c.sourceType === 'ai_generated');
    const completedDl = video.latestDownload?.status === 'completed' ? video.latestDownload : null;
    const activeDl = video.latestDownload && (video.latestDownload.status === 'queued' || video.latestDownload.status === 'downloading')
      ? video.latestDownload
      : null;

    const previewSrc = completedDl?.downloadUrl ? getApiUrl(completedDl.downloadUrl) : video.mediaUrl;
    const dimText = video.width && video.height ? `${video.width}×${video.height}` : '9:16';
    const durText = formatDuration(video.durationSec);

    const dlBadgeHtml = completedDl || video.status === 'downloaded'
      ? `<span class="badge badge-green">✓ Downloaded</span>`
      : activeDl
        ? `<span class="badge badge-blue">Downloading ${activeDl.progressPct}%…</span>`
        : `<span class="badge badge-neutral">Queued</span>`;

    container.innerHTML = `
      ${discoverBarHtml}
      <div class="queue-header">
        <span>Clip <strong>${currentIndex + 1}</strong> of <strong>${queue.length}</strong> ${dlBadgeHtml}</span>
        <span>EU/US · Comedy · 10s–40s · ${escapeHtml(dimText)}</span>
      </div>

      <article class="card card-pad">
        <div class="workflow-grid">
          <!-- Left: Clean 9:16 Video Player -->
          <div>
            <div class="media-stage">
              <video controls preload="metadata" src="${escapeHtml(previewSrc)}" poster="${escapeHtml(video.thumbnailUrl || '')}"></video>
              ${durText ? `<span class="duration-pill">${durText}</span>` : ''}
            </div>
          </div>

          <!-- Right: Title, Caption & Primary Action -->
          <div>
            <h2 class="video-title">${escapeHtml(video.title)}</h2>
            <p class="video-sub">${escapeHtml(video.creatorName)}${durText ? ` · ${durText}` : ''} · ${escapeHtml(dimText)} · ${escapeHtml(video.metadata?.license || 'Open License')}</p>

            <div class="caption-tabs" role="tablist">
              <button type="button" class="tab-chip ${selectedCaptionSource === 'original' ? 'active' : ''}" data-cap-tab="original">Original Caption</button>
              <button type="button" class="tab-chip ${selectedCaptionSource === 'ai_generated' ? 'active' : ''}" data-cap-tab="ai_generated">AI Caption${hasAi ? '' : ' (generate)'}</button>
            </div>

            <textarea
              id="captionEditor"
              class="textarea"
              data-video-id="${escapeHtml(video.id)}"
              data-cap-id="${escapeHtml(activeCap?.id || '')}"
              aria-label="Caption"
            >${escapeHtml(preservedText)}</textarea>

            <div style="margin-top:12px">
              <button type="button" id="mainActionBtn" class="btn btn-primary btn-cta" ${(activeDl || downloadSubmitting) ? 'disabled' : ''}>
                ${completedDl ? '✓ DOWNLOADED · COPY CAPTION' : activeDl ? `AUTO-DOWNLOADING (${activeDl.progressPct}%)…` : 'DOWNLOAD VIDEO + COPY CAPTION'}
              </button>
            </div>

            ${(downloadFeedback || clipboardFeedback) ? `
              <div class="status-stack">
                ${downloadFeedback ? `
                  <div class="status-box ${downloadFeedback.kind === 'ok' ? 'ok' : downloadFeedback.kind === 'err' ? 'err' : downloadFeedback.kind === 'warn' ? 'warn' : ''}">
                    <strong>Download:</strong> ${escapeHtml(downloadFeedback.text)}
                    ${activeDl ? `
                      <div class="progress-track"><div class="progress-fill" style="width:${activeDl.progressPct}%"></div></div>
                      <div style="margin-top:8px"><button type="button" class="btn btn-sm btn-danger" id="cancelDlBtn">Cancel</button></div>
                    ` : ''}
                    ${completedDl?.downloadUrl ? `
                      <div style="margin-top:8px"><a class="btn btn-sm btn-success" href="${escapeHtml(getApiUrl(completedDl.downloadUrl))}" download>Save Copy</a></div>
                    ` : ''}
                  </div>
                ` : ''}
                ${clipboardFeedback ? `
                  <div class="status-box ${clipboardFeedback.kind === 'ok' ? 'ok' : 'err'}">
                    <strong>Clipboard:</strong> ${escapeHtml(clipboardFeedback.text)}
                  </div>
                ` : ''}
              </div>
            ` : ''}

            <div class="action-row">
              <button type="button" class="btn btn-sm" id="copyAgainBtn">Copy Caption</button>
              <button type="button" class="btn btn-sm" id="genCaptionBtn" ${aiBusy ? 'disabled' : ''}>${aiBusy ? 'Working…' : 'AI Rewrite'}</button>
              <button type="button" class="btn btn-sm" id="shortenCaptionBtn" ${aiBusy ? 'disabled' : ''}>Shorten</button>
              <a class="btn btn-sm" href="${escapeHtml(video.sourceUrl)}" target="_blank" rel="noopener noreferrer">Source ↗</a>
            </div>

            <div class="nav-controls">
              <button type="button" class="btn btn-sm" id="prevVideoBtn" ${currentIndex === 0 ? 'disabled' : ''}>← Previous</button>
              <button type="button" class="btn btn-sm" id="skipVideoBtn">Skip</button>
              <button type="button" class="btn btn-sm btn-success" id="markPostedBtn">Posted</button>
              <button type="button" class="btn btn-sm btn-primary" id="nextVideoBtn" style="margin-left:auto" ${currentIndex >= queue.length - 1 ? 'disabled' : ''}>Next →</button>
            </div>
          </div>
        </div>
      </article>
    `;

    bindTopEvents(container);
    bindCardEvents(container, video, activeDl);
  }

  function bindTopEvents(container) {
    container.querySelector('#wfTopicDiscoverForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const counts = ctx.state.discoveryStatus?.counts || {};
      const more = queue.length > 0 || (counts.clearedVideos || 0) > 0;
      ctx.runDiscoveryNow(container.querySelector('#wfTopicInput')?.value || '', { discoverMore: more });
    });
    container.querySelector('#discoverMoreSyncBtn')?.addEventListener('click', () => {
      ctx.runDiscoveryNow(container.querySelector('#wfTopicInput')?.value || '', { discoverMore: true });
    });
    const handleClearCurrent = () => {
      if (window.confirm('Clear all current videos from Queue & Videos so new discoveries appear separately?\n\nYour downloaded MP4 files in video_store and duplicate protection stay intact.')) {
        ctx.clearCurrentVideos('current');
      }
    };
    container.querySelector('#clearQueueVideosBtn')?.addEventListener('click', handleClearCurrent);
    container.querySelector('#clearCompletedBatchBtn')?.addEventListener('click', handleClearCurrent);
    container.querySelector('#clearSeedBtn')?.addEventListener('click', () => {
      ctx.state.lastSeedContext = null;
      render();
    });
    container.querySelectorAll('[data-quick-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = container.querySelector('#wfTopicInput');
        if (input) input.value = btn.dataset.quickTag;
        ctx.runDiscoveryNow(btn.dataset.quickTag, { discoverMore: queue.length > 0 });
      });
    });
  }

  function bindCardEvents(container, video, activeDl) {
    container.querySelectorAll('[data-cap-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedCaptionSource = btn.dataset.capTab;
        render();
      });
    });

    const getEditorText = () => container.querySelector('#captionEditor')?.value || '';

    container.querySelector('#mainActionBtn')?.addEventListener('click', async () => {
      if (downloadSubmitting) return;
      const clipRes = await copyToClipboard(getEditorText());
      clipboardFeedback = clipRes.ok
        ? { kind: 'ok', text: 'Caption copied.' }
        : { kind: 'err', text: clipRes.error };

      if (!ctx.state.user) {
        downloadFeedback = { kind: 'warn', text: 'Sign in to save videos locally.', download: null };
        ctx.openAuthModal('login');
        render();
        return;
      }

      downloadSubmitting = true;
      downloadFeedback = { kind: 'info', text: 'Starting local download…', download: null };
      render();

      try {
        const res = await apiRequest(`/api/videos/${encodeURIComponent(video.id)}/download`, { method: 'POST', body: {} });
        video.latestDownload = res.download;
        if (res.reused && res.download.status === 'completed') {
          downloadFeedback = {
            kind: 'ok',
            text: `Already saved locally — duplicate prevented (${formatBytes(res.download.fileSizeBytes)})${res.download.localPath ? ` → ${res.download.localPath}` : ''}`,
            download: res.download,
          };
        } else if (res.download.status === 'completed' && res.download.downloadUrl) {
          downloadFeedback = {
            kind: 'ok',
            text: `Saved locally (${formatBytes(res.download.fileSizeBytes)})${res.download.localPath ? ` → ${res.download.localPath}` : ''}`,
            download: res.download,
          };
          triggerFileDownload(getApiUrl(res.download.downloadUrl), res.download.fileName);
        } else {
          downloadFeedback = { kind: 'info', text: 'Downloading to local folder…', download: res.download };
          startDownloadPolling(res.download.id, video.id);
        }
      } catch (err) {
        downloadFeedback = { kind: 'err', text: err.message, download: null };
      } finally {
        downloadSubmitting = false;
      }
      render();
    });

    container.querySelector('#cancelDlBtn')?.addEventListener('click', async () => {
      if (!activeDl) return;
      await apiRequest(`/api/downloads/${encodeURIComponent(activeDl.id)}/cancel`, { method: 'POST', body: {} }).catch(() => {});
      stopPolling();
      downloadFeedback = { kind: 'warn', text: 'Cancelled.', download: null };
      render();
    });

    container.querySelector('#copyAgainBtn')?.addEventListener('click', async () => {
      const res = await copyToClipboard(getEditorText());
      clipboardFeedback = res.ok ? { kind: 'ok', text: 'Caption copied.' } : { kind: 'err', text: res.error };
      render();
    });

    async function runAi(action) {
      if (!ctx.state.user) return ctx.openAuthModal('login');
      aiBusy = true;
      render();
      try {
        const res = await apiRequest(`/api/videos/${encodeURIComponent(video.id)}/captions/generate`, {
          method: 'POST',
          body: { action, currentText: getEditorText() },
        });
        video.captions = [res.caption, ...(video.captions || [])];
        selectedCaptionSource = 'ai_generated';
        ctx.toast('AI caption ready.', 'ok');
      } catch (err) {
        ctx.toast(err.message, 'err');
      } finally {
        aiBusy = false;
        render();
      }
    }

    container.querySelector('#genCaptionBtn')?.addEventListener('click', () => runAi('regenerate'));
    container.querySelector('#shortenCaptionBtn')?.addEventListener('click', () => runAi('shorten'));

    container.querySelector('#prevVideoBtn')?.addEventListener('click', () => {
      if (currentIndex > 0) { currentIndex -= 1; resetCardStateForCurrent(); render(); }
    });
    container.querySelector('#nextVideoBtn')?.addEventListener('click', () => {
      if (currentIndex < queue.length - 1) { currentIndex += 1; resetCardStateForCurrent(); render(); }
    });
    container.querySelector('#skipVideoBtn')?.addEventListener('click', async () => {
      if (!ctx.state.user) return ctx.openAuthModal('login');
      await apiRequest(`/api/videos/${encodeURIComponent(video.id)}/status`, { method: 'POST', body: { status: 'skipped' } });
      video.status = 'skipped';
      ctx.toast('Skipped.', 'info');
      render();
    });
    container.querySelector('#markPostedBtn')?.addEventListener('click', async () => {
      if (!ctx.state.user) return ctx.openAuthModal('login');
      await apiRequest(`/api/videos/${encodeURIComponent(video.id)}/status`, { method: 'POST', body: { status: 'posted' } });
      video.status = 'posted';
      ctx.toast('Marked as posted.', 'ok');
      render();
    });
  }

  return { load: loadQueue, stop: stopPolling };
}
