import os from 'node:os';
import {
  authenticateRequest,
  buildClearSessionCookie,
  buildSessionCookie,
  destroySession,
  getMaskedCredentialStatus,
  logAudit,
  loginUser,
  registerUser,
  saveCredential,
  verifyCsrf,
} from './services/authService.js';
import { importDirectVideo, runDiscoveryCycle } from './services/discoveryService.js';
import {
  generateAndStoreAiCaption,
  getVideoCaptions,
  transcribePermittedVideo,
} from './services/captionService.js';
import { resolveAiConfig } from './services/aiService.js';
import {
  cancelVideoDownload,
  formatDownloadRow,
  requestVideoDownload,
} from './services/downloadService.js';
import { RateLimiter, clampNumber, safeJsonParse, sanitizeText } from './utils/http.js';
import { validateExternalMediaUrl } from './utils/ssrf.js';
import { randomId } from './utils/crypto.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function createApiRouter({ db, config, rateLimiter = new RateLimiter(), hooks = {} }) {
  function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        ...extraHeaders,
      },
    });
  }

  function isLocalhostOrLanOrigin(origin) {
    return /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/i.test(
      String(origin || '').trim(),
    );
  }

  function isLocalOrLanIp(rawIp) {
    let cleaned = String(rawIp || '').split(',')[0].trim();
    if (cleaned.startsWith('::ffff:')) cleaned = cleaned.slice(7);
    if (cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === 'localhost') return true;
    if (/^10\./.test(cleaned)) return true;
    if (/^192\.168\./.test(cleaned)) return true;
    const m172 = cleaned.match(/^172\.(\d+)\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return false;
  }

  function applyCorsHeaders(headers, request) {
    const origin = request.headers.get('origin');
    if (origin && (origin === config.corsOrigin || config.corsOrigin === '*' || isLocalhostOrLanOrigin(origin))) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers['Access-Control-Allow-Headers'] = 'Content-Type, X-CSRF-Token';
      headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
    }
    return headers;
  }

  async function readJsonBody(request) {
    try {
      const text = await request.text();
      if (!text) return {};
      if (text.length > 512 * 1024) throw new Error('PAYLOAD_TOO_LARGE');
      return JSON.parse(text);
    } catch (err) {
      if (err?.message === 'PAYLOAD_TOO_LARGE') throw err;
      throw new Error('INVALID_JSON');
    }
  }

  async function hydrateVideos(rows, userId = null) {
    if (!rows.length) return [];
    const results = [];
    for (const v of rows) {
      const captions = await getVideoCaptions(db, v.id);
      const latestDownload = await db.get(
        `SELECT * FROM video_downloads WHERE video_id = ? ORDER BY created_at DESC LIMIT 1`,
        [v.id],
      );
      const savedRows = userId
        ? await db.all(`SELECT collection_name FROM saved_videos WHERE user_id = ? AND video_id = ?`, [userId, v.id])
        : [];

      results.push({
        id: v.id,
        sourceId: v.source_id,
        sourceType: v.source_type,
        sourceName: v.source_name,
        externalVideoId: v.external_video_id,
        sourceUrl: v.source_url,
        mediaUrl: v.authorized_media_url,
        title: v.title,
        description: v.description,
        creatorName: v.creator_name,
        thumbnailUrl: v.thumbnail_url,
        publishedAt: v.published_at,
        durationSec: v.duration_sec,
        width: v.width ?? null,
        height: v.height ?? null,
        language: v.language,
        categorySlug: v.category_slug,
        aiSummary: v.ai_summary,
        aiSubject: v.ai_subject,
        aiRelevanceScore: Number(v.ai_relevance_score || 0),
        recencyScore: Number(v.recency_score || 0),
        combinedScore: Number(v.combined_score || 0),
        aiAnalysisMode: v.ai_analysis_mode,
        isSensitive: Boolean(v.is_sensitive),
        sensitiveReason: v.sensitive_reason,
        downloadEligibility: v.download_eligibility,
        downloadEligibilityReason: v.download_eligibility_reason,
        metadata: safeJsonParse(v.metadata_json, {}),
        status: v.status,
        isHidden: Boolean(v.is_hidden),
        reportedReason: v.reported_reason,
        discoveredAt: v.discovered_at,
        captions,
        latestDownload: formatDownloadRow(latestDownload),
        savedCollections: savedRows.map((s) => s.collection_name),
      });
    }
    return results;
  }

  return async function handleApiRequest(request, clientMeta = {}) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();
    const ip = clientMeta.ip || request.headers.get('x-forwarded-for') || '127.0.0.1';
    const userAgent = request.headers.get('user-agent') || '';
    const corsHeaders = applyCorsHeaders({}, request);

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const isAuthEndpoint = pathname.startsWith('/api/auth/login') || pathname.startsWith('/api/auth/register');
    const rate = rateLimiter.check(`${ip}:${isAuthEndpoint ? 'auth' : 'api'}`, isAuthEndpoint ? 20 : 200, 60_000);
    if (!rate.allowed) {
      return jsonResponse(
        { error: 'Too many requests. Please try again shortly.', retryAfterSec: rate.retryAfterSec },
        429,
        { ...corsHeaders, 'Retry-After': String(rate.retryAfterSec) },
      );
    }

    const auth = await authenticateRequest(db, request);

    if (
      auth &&
      MUTATING_METHODS.has(method) &&
      pathname !== '/api/auth/login' &&
      pathname !== '/api/auth/register'
    ) {
      if (!verifyCsrf(auth, request)) {
        return jsonResponse({ error: 'Invalid or missing CSRF token. Refresh the page and try again.' }, 403, corsHeaders);
      }
    }

    const requireAuth = () => {
      if (!auth) return jsonResponse({ error: 'Authentication required. Please sign in.' }, 401, corsHeaders);
      return null;
    };

    const requireAdmin = () => {
      if (!auth) return jsonResponse({ error: 'Authentication required.' }, 401, corsHeaders);
      if (auth.user.role !== 'admin') {
        return jsonResponse({ error: 'Administrator privileges are required for this action.' }, 403, corsHeaders);
      }
      return null;
    };

    try {
      // ==================== HEALTH ====================
      if (method === 'GET' && pathname === '/api/health') {
        const health = await db.healthCheck();
        const hbRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'worker_heartbeat'`);
        return jsonResponse({
          ok: health.healthy,
          database: health,
          downloadsDir: config.downloadStorageDir,
          lanUrls: Object.values(os.networkInterfaces())
            .flat()
            .filter((info) => info && info.family === 'IPv4' && !info.internal && info.address && !info.address.startsWith('169.254.'))
            .map((info) => `http://${info.address}:${config.port}`),
          worker: safeJsonParse(hbRow?.value_json, null),
          timestamp: new Date().toISOString(),
        }, 200, corsHeaders);
      }

      // ==================== AUTH ====================
      if (method === 'GET' && pathname === '/api/auth/me') {
        const userCountRow = await db.get('SELECT COUNT(*) AS count FROM users');
        const hasUsers = Number(userCountRow?.count || 0) > 0;
        if (!auth) {
          return jsonResponse({ authenticated: false, hasUsers, user: null, csrfToken: null, preferences: null }, 200, corsHeaders);
        }
        const prefRow = await db.get('SELECT * FROM user_preferences WHERE user_id = ?', [auth.user.id]);
        return jsonResponse({
          authenticated: true,
          hasUsers,
          user: auth.user,
          csrfToken: auth.csrfToken,
          preferences: formatPreferences(prefRow),
        }, 200, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(request);
        const result = await registerUser(db, {
          email: body.email,
          username: body.username,
          password: body.password,
          ip,
          userAgent,
        });
        if (!result.ok) return jsonResponse({ error: result.error }, result.status, corsHeaders);
        const prefRow = await db.get('SELECT * FROM user_preferences WHERE user_id = ?', [result.user.id]);
        return jsonResponse(
          { authenticated: true, user: result.user, csrfToken: result.session.csrfToken, preferences: formatPreferences(prefRow) },
          201,
          { ...corsHeaders, 'Set-Cookie': buildSessionCookie(result.session.rawToken, config) },
        );
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(request);
        const result = await loginUser(db, {
          identifier: body.identifier || body.email || body.username,
          password: body.password,
          ip,
          userAgent,
        });
        if (!result.ok) return jsonResponse({ error: result.error }, result.status, corsHeaders);
        const prefRow = await db.get('SELECT * FROM user_preferences WHERE user_id = ?', [result.user.id]);
        return jsonResponse(
          { authenticated: true, user: result.user, csrfToken: result.session.csrfToken, preferences: formatPreferences(prefRow) },
          200,
          { ...corsHeaders, 'Set-Cookie': buildSessionCookie(result.session.rawToken, config) },
        );
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        if (auth) {
          await destroySession(db, auth.sessionId);
          await logAudit(db, { userId: auth.user.id, action: 'logout', resourceType: 'session', resourceId: auth.sessionId, ip, userAgent });
        }
        return jsonResponse({ ok: true }, 200, { ...corsHeaders, 'Set-Cookie': buildClearSessionCookie(config) });
      }

      // ==================== PREFERENCES ====================
      if (method === 'PUT' && pathname === '/api/preferences') {
        const guard = requireAuth();
        if (guard) return guard;
        const body = await readJsonBody(request);
        const categories = Array.isArray(body.preferredCategories) ? body.preferredCategories.map(String) : [];
        const languages = Array.isArray(body.preferredLanguages) && body.preferredLanguages.length ? body.preferredLanguages.map(String) : ['en'];
        const maxDuration = clampNumber(body.maxDurationSec, 15, 7200, 600);
        const minRel = clampNumber(body.minRelevanceScore, 0, 100, 0);
        const defaultCaptionMode = ['original', 'transcript', 'ai_generated'].includes(body.defaultCaptionMode) ? body.defaultCaptionMode : 'original';
        const hideSensitive = body.hideSensitive === false ? 0 : 1;

        await db.run(
          `INSERT INTO user_preferences (id, user_id, preferred_categories_json, preferred_languages_json, max_duration_sec, min_relevance_score, default_caption_mode, hide_sensitive, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET
             preferred_categories_json = excluded.preferred_categories_json,
             preferred_languages_json = excluded.preferred_languages_json,
             max_duration_sec = excluded.max_duration_sec,
             min_relevance_score = excluded.min_relevance_score,
             default_caption_mode = excluded.default_caption_mode,
             hide_sensitive = excluded.hide_sensitive,
             updated_at = datetime('now')`,
          [randomId('pref'), auth.user.id, JSON.stringify(categories), JSON.stringify(languages), maxDuration, minRel, defaultCaptionMode, hideSensitive],
        );

        const row = await db.get('SELECT * FROM user_preferences WHERE user_id = ?', [auth.user.id]);
        return jsonResponse({ preferences: formatPreferences(row) }, 200, corsHeaders);
      }

      // ==================== CATEGORIES & STATUS ====================
      if (method === 'GET' && pathname === '/api/categories') {
        const rows = await db.all('SELECT id, slug, name, description, is_active, sort_order FROM categories ORDER BY sort_order ASC');
        return jsonResponse({ categories: rows }, 200, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/discovery/status') {
        const sources = await db.all('SELECT * FROM video_sources ORDER BY created_at DESC');
        const activeFeeds = sources.filter((s) => s.is_active && s.source_type === 'rss_feed');
        const aiCfg = await resolveAiConfig(db, config);
        const schedRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_scheduler'`);
        const hbRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'worker_heartbeat'`);
        const latestJob = await db.get(`SELECT * FROM discovery_jobs ORDER BY created_at DESC LIMIT 1`);
        const totalRow = await db.get(`SELECT COUNT(*) AS total FROM discovered_videos WHERE is_hidden = 0 AND download_eligibility = 'permitted'`);
        const clearedRow = await db.get(`SELECT COUNT(*) AS total FROM discovered_videos WHERE is_hidden = 1 AND download_eligibility = 'permitted'`);
        const unprocessedRow = await db.get(`SELECT COUNT(*) AS cnt FROM discovered_videos WHERE is_hidden = 0 AND download_eligibility = 'permitted' AND status IN ('discovered', 'reviewed', 'downloaded')`);
        const visibleDlRow = await db.get(
          `SELECT COUNT(DISTINCT d.video_id) AS cnt
           FROM video_downloads d
           JOIN discovered_videos v ON v.id = d.video_id
           WHERE d.status = 'completed' AND v.is_hidden = 0`,
        );
        const downloadedRow = await db.get(`SELECT COUNT(*) AS cnt, COALESCE(SUM(file_size_bytes), 0) AS bytes FROM video_downloads WHERE status = 'completed'`);
        const activeDlRow = await db.get(`SELECT COUNT(*) AS cnt FROM video_downloads WHERE status IN ('queued', 'downloading')`);

        return jsonResponse({
          openDiscoveryReady: true,
          openSources: ['Wikimedia Commons', 'Internet Archive'],
          activeFeedCount: activeFeeds.length,
          totalSources: sources.length,
          downloadsDir: config.downloadStorageDir,
          ai: {
            provider: aiCfg.provider,
            configured: aiCfg.configured,
            model: aiCfg.model,
          },
          scheduler: safeJsonParse(schedRow?.value_json, {}),
          worker: safeJsonParse(hbRow?.value_json, null),
          latestJob: latestJob ? formatJobRow(latestJob) : null,
          counts: {
            totalVideos: Number(totalRow?.total || 0),
            clearedVideos: Number(clearedRow?.total || 0),
            unprocessedVideos: Number(unprocessedRow?.cnt || 0),
            visibleDownloadedVideos: Number(visibleDlRow?.cnt || 0),
            downloadedVideos: Number(downloadedRow?.cnt || 0),
            downloadedBytes: Number(downloadedRow?.bytes || 0),
            activeDownloads: Number(activeDlRow?.cnt || 0),
          },
        }, 200, corsHeaders);
      }

      // ==================== VIDEO SOURCES (RSS FEEDS) ====================
      if (method === 'GET' && pathname === '/api/sources') {
        const rows = await db.all('SELECT * FROM video_sources ORDER BY created_at DESC');
        return jsonResponse({ sources: rows }, 200, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/sources') {
        const guard = requireAuth();
        if (guard) return guard;
        const body = await readJsonBody(request);
        const rawUrl = sanitizeText(body.url, 1000);
        const check = await validateExternalMediaUrl(rawUrl, { allowLocalhostForTests: Boolean(hooks.allowLocalhostForTests) });
        if (!check.valid) {
          return jsonResponse({ error: `Invalid or blocked feed URL: ${check.reason}` }, 400, corsHeaders);
        }
        const name = sanitizeText(body.name || new URL(check.url).hostname, 120);
        const categorySlug = sanitizeText(body.categorySlug || 'trending-discussions', 60);
        const existing = await db.get('SELECT id FROM video_sources WHERE url = ?', [check.url]);
        if (existing) {
          return jsonResponse({ error: 'This RSS video feed URL is already saved.' }, 409, corsHeaders);
        }

        const id = randomId('src');
        await db.run(
          `INSERT INTO video_sources (id, name, source_type, url, category_slug, is_active, created_by)
           VALUES (?, ?, 'rss_feed', ?, ?, 1, ?)`,
          [id, name, check.url, categorySlug, auth.user.id],
        );
        await logAudit(db, { userId: auth.user.id, action: 'source_added', resourceType: 'video_source', resourceId: id, ip, userAgent, details: { name, url: check.url } });
        const row = await db.get('SELECT * FROM video_sources WHERE id = ?', [id]);
        return jsonResponse({ ok: true, source: row }, 201, corsHeaders);
      }

      const sourceMatch = pathname.match(/^\/api\/sources\/([^/]+)$/);
      if (sourceMatch) {
        const sourceId = decodeURIComponent(sourceMatch[1]);
        if (method === 'PUT') {
          const guard = requireAuth();
          if (guard) return guard;
          const body = await readJsonBody(request);
          await db.run(
            `UPDATE video_sources
             SET name = COALESCE(?, name),
                 is_active = COALESCE(?, is_active),
                 category_slug = COALESCE(?, category_slug),
                 updated_at = datetime('now')
             WHERE id = ?`,
            [
              body.name ? sanitizeText(body.name, 120) : null,
              body.isActive === undefined ? null : (body.isActive ? 1 : 0),
              body.categorySlug ? sanitizeText(body.categorySlug, 60) : null,
              sourceId,
            ],
          );
          const row = await db.get('SELECT * FROM video_sources WHERE id = ?', [sourceId]);
          return jsonResponse({ ok: true, source: row }, 200, corsHeaders);
        }
        if (method === 'DELETE') {
          const guard = requireAuth();
          if (guard) return guard;
          await db.run('DELETE FROM video_sources WHERE id = ?', [sourceId]);
          return jsonResponse({ ok: true }, 200, corsHeaders);
        }
      }

      // ==================== DISCOVERY & DIRECT URL IMPORT ====================
      if (method === 'POST' && pathname === '/api/discovery/run') {
        const guard = requireAuth();
        if (guard) return guard;
        const body = await readJsonBody(request);
        const result = await runDiscoveryCycle(db, config, {
          triggerType: 'manual',
          query: sanitizeText(body.query || '', 1000),
          discoverMore: Boolean(body.discoverMore),
          sourceIds: Array.isArray(body.sourceIds) ? body.sourceIds : null,
          includeOpenSources: body.includeOpenSources !== false,
          autoDownload: body.autoDownload !== false,
          userId: auth.user.id,
          maxVideos: body.maxVideos ? clampNumber(body.maxVideos, 1, 100, 100) : 100,
          allowLocalhostForTests: Boolean(hooks.allowLocalhostForTests),
          fetchImpl: hooks.fetchImpl || globalThis.fetch,
          onDownloadQueued: hooks.onDownloadQueued,
        });

        if (result.jobId) {
          await logAudit(db, {
            userId: auth.user.id,
            action: 'discovery_run',
            resourceType: 'discovery_job',
            resourceId: result.jobId,
            ip,
            userAgent,
            details: { status: result.status, discoveredCount: result.discoveredCount, duplicateCount: result.duplicateCount, seedContext: result.seedContext || null },
          });
        }
        return jsonResponse(result, result.status === 'failed' ? 400 : 200, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/discovery/jobs') {
        const guard = requireAuth();
        if (guard) return guard;
        const rows = await db.all('SELECT * FROM discovery_jobs ORDER BY created_at DESC LIMIT 30');
        return jsonResponse({ jobs: rows.map(formatJobRow) }, 200, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/videos/clear') {
        const guard = requireAuth();
        if (guard) return guard;
        const body = await readJsonBody(request);
        const scope = body.scope === 'posted' ? 'posted' : 'current';
        const whereSql = scope === 'posted'
          ? `is_hidden = 0 AND download_eligibility = 'permitted' AND status IN ('posted', 'skipped', 'caption_copied')`
          : `is_hidden = 0 AND download_eligibility = 'permitted'`;

        const res = await db.run(
          `UPDATE discovered_videos SET is_hidden = 1, updated_at = datetime('now') WHERE ${whereSql}`,
        );
        const clearedCount = Number(res?.changes || 0);
        await logAudit(db, {
          userId: auth.user.id,
          action: 'videos_cleared',
          resourceType: 'discovered_videos',
          resourceId: scope,
          ip,
          userAgent,
          details: { scope, clearedCount },
        });
        return jsonResponse({ ok: true, scope, clearedCount }, 200, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/videos/import') {
        const guard = requireAuth();
        if (guard) return guard;
        const body = await readJsonBody(request);
        const res = await importDirectVideo(db, config, {
          url: sanitizeText(body.url, 1500),
          title: sanitizeText(body.title, 180),
          description: sanitizeText(body.description, 3000),
          creatorName: sanitizeText(body.creatorName, 100),
          categorySlug: body.categorySlug ? sanitizeText(body.categorySlug, 60) : null,
          thumbnailUrl: body.thumbnailUrl ? sanitizeText(body.thumbnailUrl, 1000) : null,
        }, {
          userId: auth.user.id,
          allowLocalhostForTests: Boolean(hooks.allowLocalhostForTests),
          fetchImpl: hooks.fetchImpl || globalThis.fetch,
        });

        if (!res.ok) {
          return jsonResponse({ error: res.error, code: res.code, existingId: res.existingId }, res.status, corsHeaders);
        }

        const row = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [res.videoId]);
        const [video] = await hydrateVideos([row], auth.user.id);
        return jsonResponse({ ok: true, video }, 201, corsHeaders);
      }

      // ==================== LOCALHOST & LAN SYNC BRIDGE (FOR WEB / MOBILE PHONE) ====================
      if (pathname.startsWith('/api/local/')) {
        if (!isLocalOrLanIp(ip)) {
          return jsonResponse({ error: 'Local sync endpoints are restricted to localhost and local Wi-Fi LAN devices.' }, 403, corsHeaders);
        }

        if (method === 'GET' && pathname === '/api/local/feed') {
          const limit = clampNumber(url.searchParams.get('limit'), 1, 200, 100);
          const filter = url.searchParams.get('filter') || 'all';
          const includeCleared = url.searchParams.get('includeCleared') === 'true';
          const search = sanitizeText(url.searchParams.get('search') || '', 120);

          const where = [
            `download_eligibility = 'permitted'`,
            `((category_slug = 'comedy' AND duration_sec BETWEEN 10 AND 40 AND width IS NOT NULL AND height IS NOT NULL AND height > width AND (CAST(width AS REAL) / height) BETWEEN 0.42 AND 0.75) OR source_type IN ('direct_url', 'rss_feed'))`,
          ];
          const params = [];
          if (!includeCleared) where.push(`is_hidden = 0`);
          if (filter === 'pending') {
            where.push(`NOT EXISTS (SELECT 1 FROM video_downloads d WHERE d.video_id = discovered_videos.id AND d.status = 'completed')`);
          } else if (filter === 'downloaded') {
            where.push(`EXISTS (SELECT 1 FROM video_downloads d WHERE d.video_id = discovered_videos.id AND d.status = 'completed')`);
          }
          if (search) {
            where.push(`(LOWER(title) LIKE ? OR LOWER(description) LIKE ? OR LOWER(creator_name) LIKE ?)`);
            const like = `%${search.toLowerCase()}%`;
            params.push(like, like, like);
          }

          const rows = await db.all(
            `SELECT * FROM discovered_videos WHERE ${where.join(' AND ')} ORDER BY discovered_at DESC LIMIT ?`,
            [...params, limit],
          );
          const videos = await hydrateVideos(rows, auth?.user?.id || null);
          return jsonResponse({ ok: true, count: videos.length, videos }, 200, corsHeaders);
        }

        if (method === 'POST' && pathname === '/api/local/discover') {
          const body = await readJsonBody(request);
          const result = await runDiscoveryCycle(db, config, {
            triggerType: 'manual',
            query: sanitizeText(body.query || '', 1000),
            discoverMore: Boolean(body.discoverMore),
            sourceIds: Array.isArray(body.sourceIds) ? body.sourceIds : null,
            includeOpenSources: body.includeOpenSources !== false,
            autoDownload: body.autoDownload === true,
            userId: auth?.user?.id || null,
            maxVideos: body.maxVideos ? clampNumber(body.maxVideos, 15, 100, 100) : 100,
            allowLocalhostForTests: Boolean(hooks.allowLocalhostForTests),
            fetchImpl: hooks.fetchImpl || globalThis.fetch,
            urlValidator: hooks.urlValidator,
            onDownloadQueued: hooks.onDownloadQueued,
          });
          const rows = await db.all(
            `SELECT * FROM discovered_videos WHERE is_hidden = 0 AND download_eligibility = 'permitted' ORDER BY discovered_at DESC LIMIT 120`,
          );
          const videos = await hydrateVideos(rows, auth?.user?.id || null);
          return jsonResponse({ ...result, ok: result.status !== 'failed', videos }, result.status === 'failed' ? 400 : 200, corsHeaders);
        }

        if (method === 'POST' && pathname === '/api/local/clear') {
          const res = await db.run(
            `UPDATE discovered_videos SET is_hidden = 1, updated_at = datetime('now') WHERE is_hidden = 0 AND download_eligibility = 'permitted'`,
          );
          return jsonResponse({ ok: true, clearedCount: Number(res?.changes || 0) }, 200, corsHeaders);
        }
      }

      // ==================== VIDEOS (DOWNLOADABLE ONLY) ====================
      if (method === 'GET' && pathname === '/api/videos') {
        const mode = url.searchParams.get('mode') || 'feed';
        const sort = url.searchParams.get('sort') || (mode === 'queue' ? 'latest' : 'latest');
        const category = url.searchParams.get('category') || '';
        const processed = url.searchParams.get('processed') || (mode === 'queue' ? 'unprocessed' : 'all');
        const search = sanitizeText(url.searchParams.get('search') || '', 120);
        const includeHidden = url.searchParams.get('includeHidden') === 'true';
        const page = clampNumber(url.searchParams.get('page'), 1, 1000, 1);
        const limit = clampNumber(url.searchParams.get('limit'), 1, 150, mode === 'queue' ? 100 : 100);
        const offset = (page - 1) * limit;

        // Strictly return downloadable vertical 9:16 short funny comedy videos (10s–40s) for open discovery
        const where = [
          `download_eligibility = 'permitted'`,
          `((category_slug = 'comedy' AND duration_sec BETWEEN 10 AND 40 AND width IS NOT NULL AND height IS NOT NULL AND height > width AND (CAST(width AS REAL) / height) BETWEEN 0.42 AND 0.75) OR source_type IN ('direct_url', 'rss_feed'))`,
        ];
        const params = [];

        const onlyCleared = processed === 'cleared';
        if (onlyCleared) {
          where.push('is_hidden = 1');
        } else if (!includeHidden) {
          where.push('is_hidden = 0');
        }
        if (category && category !== 'all') {
          where.push('category_slug = ?');
          params.push(category);
        }
        if (processed === 'unprocessed') {
          where.push(`status IN ('discovered', 'reviewed', 'downloaded')`);
        } else if (processed === 'processed') {
          where.push(`status IN ('caption_copied', 'posted', 'skipped')`);
        }
        if (search) {
          where.push(`(title LIKE ? OR description LIKE ? OR creator_name LIKE ? OR source_name LIKE ?)`);
          const like = `%${search}%`;
          params.push(like, like, like, like);
        }

        const whereSql = `WHERE ${where.join(' AND ')}`;
        const orderBy =
          sort === 'relevant'
            ? 'ORDER BY combined_score DESC, discovered_at DESC'
            : sort === 'published'
              ? 'ORDER BY COALESCE(published_at, discovered_at) DESC'
              : 'ORDER BY discovered_at DESC';

        const countRow = await db.get(`SELECT COUNT(*) AS total FROM discovered_videos ${whereSql}`, params);
        const rows = await db.all(
          `SELECT * FROM discovered_videos ${whereSql} ${orderBy} LIMIT ? OFFSET ?`,
          [...params, limit, offset],
        );

        const videos = await hydrateVideos(rows, auth?.user?.id || null);
        return jsonResponse({
          videos,
          pagination: {
            page,
            limit,
            total: Number(countRow?.total || 0),
            totalPages: Math.max(1, Math.ceil(Number(countRow?.total || 0) / limit)),
          },
        }, 200, corsHeaders);
      }

      // Match /api/videos/:id and sub-routes
      const videoMatch = pathname.match(/^\/api\/videos\/([^/]+)(?:\/(.*))?$/);
      if (videoMatch) {
        const videoId = decodeURIComponent(videoMatch[1]);
        const sub = videoMatch[2] || '';

        if (method === 'GET' && !sub) {
          const row = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [videoId]);
          if (!row) return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
          const [hydrated] = await hydrateVideos([row], auth?.user?.id || null);
          return jsonResponse({ video: hydrated }, 200, corsHeaders);
        }

        if (method === 'GET' && sub === 'captions') {
          return jsonResponse({ captions: await getVideoCaptions(db, videoId) }, 200, corsHeaders);
        }

        if (method === 'POST' && sub === 'status') {
          const guard = requireAuth();
          if (guard) return guard;
          const body = await readJsonBody(request);
          const allowed = ['discovered', 'reviewed', 'downloaded', 'caption_copied', 'posted', 'skipped', 'unavailable'];
          if (!allowed.includes(body.status)) return jsonResponse({ error: 'Invalid status.' }, 400, corsHeaders);
          await db.run(`UPDATE discovered_videos SET status = ?, updated_at = datetime('now') WHERE id = ?`, [body.status, videoId]);
          await db.run(
            `INSERT INTO processing_history (id, video_id, user_id, action, details_json) VALUES (?, ?, ?, ?, '{}')`,
            [randomId('hist'), videoId, auth.user.id, body.status],
          );
          return jsonResponse({ ok: true, videoId, status: body.status }, 200, corsHeaders);
        }

        if (method === 'POST' && sub === 'hide') {
          const guard = requireAuth();
          if (guard) return guard;
          const body = await readJsonBody(request);
          const hidden = body.hidden === false ? 0 : 1;
          await db.run(`UPDATE discovered_videos SET is_hidden = ?, updated_at = datetime('now') WHERE id = ?`, [hidden, videoId]);
          return jsonResponse({ ok: true, videoId, isHidden: Boolean(hidden) }, 200, corsHeaders);
        }

        if (method === 'POST' && sub === 'save') {
          const guard = requireAuth();
          if (guard) return guard;
          const body = await readJsonBody(request);
          const collectionName = sanitizeText(body.collectionName || 'Saved', 80) || 'Saved';
          await db.run(
            `INSERT INTO saved_videos (id, user_id, video_id, collection_name, notes)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(user_id, video_id, collection_name) DO UPDATE SET notes = excluded.notes`,
            [randomId('sav'), auth.user.id, videoId, collectionName, sanitizeText(body.notes || '', 500)],
          );
          return jsonResponse({ ok: true, videoId, collectionName }, 201, corsHeaders);
        }

        if (method === 'DELETE' && sub === 'save') {
          const guard = requireAuth();
          if (guard) return guard;
          const col = url.searchParams.get('collectionName');
          if (col) {
            await db.run(`DELETE FROM saved_videos WHERE user_id = ? AND video_id = ? AND collection_name = ?`, [auth.user.id, videoId, col]);
          } else {
            await db.run(`DELETE FROM saved_videos WHERE user_id = ? AND video_id = ?`, [auth.user.id, videoId]);
          }
          return jsonResponse({ ok: true }, 200, corsHeaders);
        }

        if (method === 'POST' && sub === 'captions/generate') {
          const guard = requireAuth();
          if (guard) return guard;
          const video = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [videoId]);
          if (!video) return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
          const body = await readJsonBody(request);
          const action = ['generate', 'regenerate', 'shorten', 'engaging', 'hashtags'].includes(body.action) ? body.action : 'generate';
          const res = await generateAndStoreAiCaption(db, config, {
            video,
            action,
            currentText: sanitizeText(body.currentText || video.description || video.title, 2000),
            userId: auth.user.id,
            fetchImpl: hooks.fetchImpl || globalThis.fetch,
          });
          if (!res.ok) return jsonResponse({ error: res.error, code: res.code }, res.code === 'AI_UNCONFIGURED' ? 503 : 502, corsHeaders);
          return jsonResponse({ ok: true, caption: res.caption }, 201, corsHeaders);
        }

        if (method === 'POST' && sub === 'captions/transcribe') {
          const guard = requireAuth();
          if (guard) return guard;
          const video = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [videoId]);
          if (!video) return jsonResponse({ error: 'Video not found.' }, 404, corsHeaders);
          const dl = await db.get(`SELECT * FROM video_downloads WHERE video_id = ? AND status = 'completed' ORDER BY completed_at DESC LIMIT 1`, [videoId]);
          const res = await transcribePermittedVideo(db, config, {
            video,
            downloadRow: dl,
            userId: auth.user.id,
            fetchImpl: hooks.fetchImpl || globalThis.fetch,
          });
          if (!res.ok) return jsonResponse({ error: res.error, code: res.code }, 400, corsHeaders);
          return jsonResponse({ ok: true, caption: res.caption }, 201, corsHeaders);
        }

        if (method === 'POST' && sub === 'download') {
          const guard = requireAuth();
          if (guard) return guard;
          const res = await requestVideoDownload(db, config, {
            videoId,
            userId: auth.user.id,
            allowLocalhostForTests: Boolean(hooks.allowLocalhostForTests),
          });
          if (!res.ok) return jsonResponse({ error: res.error, code: res.code }, res.status, corsHeaders);
          if (typeof hooks.onDownloadQueued === 'function') hooks.onDownloadQueued(res.download.id);
          return jsonResponse(res, res.status, corsHeaders);
        }
      }

      // ==================== DOWNLOADS ====================
      const dlMatch = pathname.match(/^\/api\/downloads\/([^/]+)(?:\/(.*))?$/);
      if (dlMatch) {
        const downloadId = decodeURIComponent(dlMatch[1]);
        const sub = dlMatch[2] || '';

        if (method === 'GET' && !sub) {
          const guard = requireAuth();
          if (guard) return guard;
          const row = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
          if (!row) return jsonResponse({ error: 'Download not found.' }, 404, corsHeaders);
          return jsonResponse({ download: formatDownloadRow(row) }, 200, corsHeaders);
        }

        if (method === 'POST' && sub === 'cancel') {
          const guard = requireAuth();
          if (guard) return guard;
          const res = await cancelVideoDownload(db, downloadId);
          return jsonResponse(res.ok ? res : { error: res.error }, res.status, corsHeaders);
        }

        if (method === 'GET' && sub === 'file') {
          const guard = requireAuth();
          if (guard) return guard;
          const row = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
          if (!row || row.status !== 'completed' || !row.file_path) {
            return jsonResponse({ error: 'Downloaded file is not ready.' }, 404, corsHeaders);
          }
          if (typeof hooks.serveDownloadFile === 'function') {
            return hooks.serveDownloadFile(row, corsHeaders);
          }
          return jsonResponse({ error: 'Local download file handler is not attached.' }, 500, corsHeaders);
        }
      }

      // ==================== COLLECTIONS & HISTORY ====================
      if (method === 'GET' && pathname === '/api/collections') {
        const guard = requireAuth();
        if (guard) return guard;
        const rows = await db.all(
          `SELECT s.id AS saved_id, s.collection_name, s.notes, s.created_at AS saved_at, v.*
           FROM saved_videos s JOIN discovered_videos v ON v.id = s.video_id
           WHERE s.user_id = ? ORDER BY s.created_at DESC`,
          [auth.user.id],
        );
        const items = [];
        for (const r of rows) {
          const [vid] = await hydrateVideos([r], auth.user.id);
          items.push({ savedId: r.saved_id, collectionName: r.collection_name, notes: r.notes, savedAt: r.saved_at, video: vid });
        }
        return jsonResponse({ items }, 200, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/history') {
        const guard = requireAuth();
        if (guard) return guard;
        const rows = await db.all(
          `SELECT h.id, h.action, h.created_at, v.id AS video_id, v.title, v.source_name, v.status AS current_status
           FROM processing_history h JOIN discovered_videos v ON v.id = h.video_id
           WHERE h.user_id = ? OR h.user_id IS NULL
           ORDER BY h.created_at DESC LIMIT 80`,
          [auth.user.id],
        );
        return jsonResponse({ history: rows }, 200, corsHeaders);
      }

      // ==================== SETTINGS & ADMIN ====================
      if (pathname.startsWith('/api/admin')) {
        const guard = requireAdmin();
        if (guard) return guard;

        if (method === 'GET' && pathname === '/api/admin/overview') {
          const totalVideos = await db.get(`SELECT COUNT(*) AS count FROM discovered_videos WHERE download_eligibility = 'permitted'`);
          const downloads = await db.all(`SELECT status, COUNT(*) AS count, COALESCE(SUM(file_size_bytes), 0) AS total_bytes FROM video_downloads GROUP BY status`);
          const recentDownloads = await db.all(
            `SELECT d.id, d.file_name, d.file_path, d.file_size_bytes, d.status, d.completed_at, v.title
             FROM video_downloads d JOIN discovered_videos v ON v.id = d.video_id
             WHERE d.status = 'completed' ORDER BY d.completed_at DESC LIMIT 20`,
          );
          const dbHealth = await db.healthCheck();
          const hbRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'worker_heartbeat'`);
          const schedRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_scheduler'`);
          const aiCfg = await resolveAiConfig(db, config);
          const aiCredStatus = await getMaskedCredentialStatus(db, config, 'ai');

          return jsonResponse({
            metrics: {
              totalVideos: Number(totalVideos?.count || 0),
              downloads,
            },
            recentDownloads,
            database: dbHealth,
            storage: {
              downloadsDir: config.downloadStorageDir,
              maxDownloadSizeMb: config.maxDownloadSizeMb,
              expiryHours: config.downloadExpiryHours,
            },
            worker: safeJsonParse(hbRow?.value_json, null),
            scheduler: safeJsonParse(schedRow?.value_json, {}),
            ai: {
              provider: aiCfg.provider,
              configured: aiCfg.configured,
              model: aiCfg.model,
              baseUrl: aiCfg.baseUrl,
              credentials: aiCredStatus,
            },
          }, 200, corsHeaders);
        }

        if (method === 'PUT' && pathname === '/api/admin/settings/scheduler') {
          const body = await readJsonBody(request);
          const existingRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_scheduler'`);
          const existing = safeJsonParse(existingRow?.value_json, {}) || {};
          const updated = {
            enabled: Boolean(body.enabled),
            intervalMinutes: clampNumber(body.intervalMinutes, 5, 1440, existing.intervalMinutes || 60),
            videosPerCycle: clampNumber(body.videosPerCycle, 1, 100, existing.videosPerCycle || 20),
            maxDurationSec: clampNumber(body.maxDurationSec, 15, 7200, existing.maxDurationSec || 600),
            lastScheduledRunAt: existing.lastScheduledRunAt || null,
          };
          await db.run(
            `UPDATE system_settings SET value_json = ?, updated_by = ?, updated_at = datetime('now') WHERE key = 'discovery_scheduler'`,
            [JSON.stringify(updated), auth.user.id],
          );
          return jsonResponse({ ok: true, scheduler: updated }, 200, corsHeaders);
        }

        if (method === 'PUT' && pathname === '/api/admin/settings/ai') {
          const body = await readJsonBody(request);
          const provider = ['none', 'openai', 'gemini', 'openai_compatible'].includes(body.provider) ? body.provider : 'none';
          const updated = {
            provider,
            model: sanitizeText(body.model || (provider === 'gemini' ? 'gemini-2.0-flash' : 'gpt-4o-mini'), 100),
            baseUrl: sanitizeText(body.baseUrl || 'https://api.openai.com/v1', 250),
            enableAutoSummary: true,
            enableSensitiveFlagging: true,
          };
          await db.run(
            `UPDATE system_settings SET value_json = ?, updated_by = ?, updated_at = datetime('now') WHERE key = 'ai_config'`,
            [JSON.stringify(updated), auth.user.id],
          );
          if (typeof body.openaiApiKey === 'string' && body.openaiApiKey.trim()) {
            await saveCredential(db, config, {
              platformSlug: 'ai',
              credentialKey: 'openai_api_key',
              value: body.openaiApiKey === '__CLEAR__' ? '' : body.openaiApiKey,
              userId: auth.user.id,
            });
          }
          if (typeof body.geminiApiKey === 'string' && body.geminiApiKey.trim()) {
            await saveCredential(db, config, {
              platformSlug: 'ai',
              credentialKey: 'gemini_api_key',
              value: body.geminiApiKey === '__CLEAR__' ? '' : body.geminiApiKey,
              userId: auth.user.id,
            });
          }
          const resolved = await resolveAiConfig(db, config);
          return jsonResponse({
            ok: true,
            ai: {
              provider: resolved.provider,
              configured: resolved.configured,
              model: resolved.model,
              baseUrl: resolved.baseUrl,
              credentials: await getMaskedCredentialStatus(db, config, 'ai'),
            },
          }, 200, corsHeaders);
        }
      }

      return jsonResponse({ error: `API route not found: ${method} ${pathname}` }, 404, corsHeaders);
    } catch (err) {
      if (err?.message === 'INVALID_JSON') return jsonResponse({ error: 'Request body must be valid JSON.' }, 400, corsHeaders);
      if (err?.message === 'PAYLOAD_TOO_LARGE') return jsonResponse({ error: 'Request payload too large.' }, 413, corsHeaders);
      console.error(`[API Error] ${method} ${pathname}:`, err);
      return jsonResponse({ error: 'Internal server error.' }, 500, corsHeaders);
    }
  };
}

function formatPreferences(row) {
  if (!row) {
    return {
      preferredCategories: [],
      preferredLanguages: ['en'],
      maxDurationSec: 600,
      minRelevanceScore: 0,
      defaultCaptionMode: 'original',
      hideSensitive: true,
    };
  }
  return {
    preferredCategories: safeJsonParse(row.preferred_categories_json, []),
    preferredLanguages: safeJsonParse(row.preferred_languages_json, ['en']),
    maxDurationSec: Number(row.max_duration_sec || 600),
    minRelevanceScore: Number(row.min_relevance_score || 0),
    defaultCaptionMode: row.default_caption_mode || 'original',
    hideSensitive: Boolean(row.hide_sensitive),
  };
}

function formatJobRow(row) {
  return {
    id: row.id,
    triggerType: row.trigger_type,
    status: row.status,
    sources: safeJsonParse(row.sources_json, []),
    targetCount: Number(row.target_count || 0),
    discoveredCount: Number(row.discovered_count || 0),
    duplicateCount: Number(row.duplicate_count || 0),
    errorCount: Number(row.error_count || 0),
    summary: safeJsonParse(row.summary_json, {}),
    errorMessage: row.error_message || null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}
