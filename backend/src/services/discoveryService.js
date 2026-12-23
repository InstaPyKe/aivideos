import { buildDirectVideoCandidate, fetchRssVideoFeed } from './feedSourceService.js';
import {
  DEFAULT_MAX_DURATION_SEC,
  DEFAULT_MIN_DURATION_SEC,
  discoverFromInternetArchive,
  discoverFromWikimediaCommons,
} from './openDiscoveryService.js';
import {
  deriveRelatedSearchQueries,
  parseSearchInputForLink,
  resolveLinkMetadata,
} from './linkSeedService.js';
import { analyzeVideoContent, computeRecencyScore } from './aiService.js';
import { detectDuplicateVideo } from './duplicateService.js';
import { extractHashtagsFromText, saveVideoCaption } from './captionService.js';
import { requestVideoDownload } from './downloadService.js';
import { randomId } from '../utils/crypto.js';
import { clampNumber, safeJsonParse } from '../utils/http.js';

const DEFAULT_ROTATION_TOPICS = [
  '#funny',
  'funny friends prank',
  'comedy pov skit',
  'college campus funny',
  'dating funny comedy',
  'roommate funny skit',
  'funny gym reaction',
  'weekend party funny',
  'bestie funny meme',
  'relatable funny shorts',
  'street interview funny',
  'couple comedy skit',
  'standup comedy funny',
  'hilarious social prank',
  'british youth comedy',
  'american funny shorts',
];

/**
 * Inserts a single validated, directly downloadable video candidate after running
 * duplicate detection and AI/heuristic content intelligence, preserving its exact original caption.
 */
export async function ingestDownloadableVideo(db, config, candidate, { categories = [], targetKeywords = [], jobId = null, userId = null, fetchImpl = globalThis.fetch } = {}) {
  const dup = await detectDuplicateVideo(db, candidate);
  if (dup.isDuplicate) {
    return { ok: false, duplicate: true, reason: dup.reason, existingId: dup.existingId };
  }

  const analysis = await analyzeVideoContent(db, config, {
    ...candidate,
    platformSlug: candidate.sourceName || candidate.sourceType,
  }, {
    categories,
    targetKeywords,
    fetchImpl,
  });

  const recencyScore = computeRecencyScore(candidate.publishedAt);
  const combinedScore = Math.round(analysis.relevanceScore * 0.7 + recencyScore * 0.3);
  const videoId = randomId('vid');
  const finalCategory = candidate.categorySlug || analysis.categorySlug;

  await db.run(
    `INSERT INTO discovered_videos (
      id, source_id, source_type, source_name, external_video_id, source_url, normalized_url,
      title, description, creator_name, thumbnail_url, published_at, duration_sec, width, height, language,
      category_slug, ai_summary, ai_subject, ai_relevance_score, recency_score, combined_score,
      ai_analysis_mode, is_sensitive, sensitive_reason, download_eligibility,
      download_eligibility_reason, authorized_media_url, metadata_json, caption_norm_hash,
      status, discovery_job_id
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, 'permitted',
      ?, ?, ?, ?,
      'discovered', ?
    )`,
    [
      videoId,
      candidate.sourceId || null,
      candidate.sourceType || 'direct_url',
      candidate.sourceName || 'Direct URL',
      String(candidate.externalVideoId),
      candidate.sourceUrl,
      dup.normalizedUrl,
      candidate.title || 'Untitled Video',
      candidate.description || '',
      candidate.creatorName || 'Creator',
      candidate.thumbnailUrl || null,
      candidate.publishedAt || null,
      candidate.durationSec ?? null,
      candidate.width ?? null,
      candidate.height ?? null,
      analysis.language || candidate.language || 'unknown',
      finalCategory,
      analysis.summary || '',
      analysis.subject || '',
      analysis.relevanceScore,
      recencyScore,
      combinedScore,
      analysis.mode,
      analysis.isSensitive ? 1 : 0,
      analysis.sensitiveReason || null,
      candidate.downloadEligibilityReason || 'Direct video ready for local download.',
      candidate.authorizedMediaUrl,
      JSON.stringify(candidate.metadata || {}),
      dup.captionHash || null,
      jobId,
    ],
  );

  // Store exact original caption (never altered or fabricated)
  const origText = (candidate.originalCaption || candidate.description || candidate.title || '').trim();
  if (origText) {
    await saveVideoCaption(db, {
      videoId,
      sourceType: 'original',
      variant: 'default',
      content: origText,
      hashtags: extractHashtagsFromText(origText),
      language: analysis.language || 'unknown',
      userId,
    });
  }

  await db.run(
    `INSERT INTO processing_history (id, video_id, user_id, action, details_json)
     VALUES (?, ?, ?, 'discovered', ?)`,
    [randomId('hist'), videoId, userId, JSON.stringify({ jobId, sourceType: candidate.sourceType, score: combinedScore })],
  );

  return { ok: true, duplicate: false, videoId };
}

/**
 * Imports a direct MP4/WebM/MOV video URL directly into the downloadable queue.
 */
export async function importDirectVideo(db, config, payload, { userId = null, allowLocalhostForTests = false, fetchImpl = globalThis.fetch } = {}) {
  const prep = await buildDirectVideoCandidate({
    url: payload.url,
    title: payload.title,
    description: payload.description,
    creatorName: payload.creatorName,
    categorySlug: payload.categorySlug || null,
    thumbnailUrl: payload.thumbnailUrl || null,
    allowLocalhostForTests,
    fetchImpl,
  });
  if (!prep.ok) {
    return { ok: false, status: 400, error: prep.error };
  }

  const categories = await db.all(`SELECT id, slug, name FROM categories WHERE is_active = 1`);
  const keywords = (await db.all(`SELECT keyword FROM discovery_keywords WHERE is_active = 1`)).map((k) => k.keyword);

  const ingested = await ingestDownloadableVideo(db, config, prep.video, {
    categories,
    targetKeywords: keywords,
    userId,
    fetchImpl,
  });

  if (ingested.duplicate) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_VIDEO',
      existingId: ingested.existingId,
      error: `This video is already in your library (matched by ${ingested.reason}).`,
    };
  }

  return { ok: true, status: 201, videoId: ingested.videoId };
}

/**
 * Runs an automatic discovery cycle across:
 *  1. Open no-API-key video sources (Wikimedia Commons & Internet Archive — every video is directly downloadable)
 *  2. Any custom RSS video feeds configured by the user
 *
 * Every discovered video is guaranteed to have a direct media download URL and its exact original caption.
 */
export async function runDiscoveryCycle(db, config, options = {}) {
  const {
    triggerType = 'manual',
    query = '',
    discoverMore = false,
    sourceIds = null,
    includeOpenSources = true,
    autoDownload = true,
    userId = null,
    maxVideos = null,
    allowLocalhostForTests = false,
    fetchImpl = globalThis.fetch,
    urlValidator,
    onDownloadQueued,
  } = options;

  const schedRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_scheduler'`);
  const sched = safeJsonParse(schedRow?.value_json, {}) || {};
  const cursorRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_cursor'`);
  const cursor = safeJsonParse(cursorRow?.value_json, { topicIndex: 0, archivePage: 1, wikimediaOffset: 0 }) || { topicIndex: 0, archivePage: 1, wikimediaOffset: 0 };
  const targetCount = clampNumber(maxVideos ?? sched.videosPerCycle ?? 20, 1, 100, 20);
  const minDurationSec = DEFAULT_MIN_DURATION_SEC; // Strictly 10 seconds minimum
  const maxDurationSec = DEFAULT_MAX_DURATION_SEC; // Strictly 40 seconds maximum
  const maxSizeBytes = config.maxDownloadSizeMb * 1024 * 1024;

  const categories = await db.all(`SELECT id, slug, name FROM categories WHERE is_active = 1 ORDER BY sort_order ASC`);
  const dbKeywords = (await db.all(`SELECT keyword FROM discovery_keywords WHERE is_active = 1 ORDER BY priority DESC`)).map((k) => k.keyword);

  // Check if user pasted a shared video link / share text (e.g. TikTok Lite, YouTube, etc.)
  const linkParsed = parseSearchInputForLink(query);
  let seedContext = null;
  let searchQueries = [];

  if (linkParsed.hasLink) {
    const meta = await resolveLinkMetadata(linkParsed.seedUrl, {
      fetchImpl,
      ...(urlValidator ? { urlValidator } : {}),
    });

    if (!meta.ok) {
      return {
        jobId: null,
        query: String(query || '').trim(),
        status: 'failed',
        discoveredCount: 0,
        duplicateCount: 0,
        errorCount: 1,
        error: meta.error,
        seedContext: null,
        sources: {},
      };
    }

    const derived = await deriveRelatedSearchQueries(db, config, {
      metadata: meta,
      userNotes: linkParsed.userNotes,
      fetchImpl,
    });

    seedContext = {
      platform: meta.platform,
      originalUrl: meta.originalUrl,
      canonicalUrl: meta.canonicalUrl,
      title: meta.title || null,
      authorName: meta.authorName || null,
      subject: derived.subject,
      relatedQueries: derived.queries,
      mode: derived.mode,
    };

    if (derived.queries.length === 0) {
      // Fall back gracefully to short funny comedy discovery if the platform hid public metadata on the short link
      seedContext.relatedQueries = ['funny comedy', 'comedy skit'];
      seedContext.note = `${meta.platform} did not expose public title/caption metadata for that link; discovering short 10s–40s vertical funny comedy videos instead.`;
      searchQueries = seedContext.relatedQueries;
    } else {
      searchQueries = derived.queries;
    }
  }

  // Pick search topic(s) and pagination cursor so "Discover More" always syncs fresh unseen videos
  const topicPool = dbKeywords.length ? [...DEFAULT_ROTATION_TOPICS, ...dbKeywords] : DEFAULT_ROTATION_TOPICS;
  const startTopicIndex = Number(cursor.topicIndex || 0) % topicPool.length;
  const archivePage = discoverMore ? Math.max(1, Number(cursor.archivePage || 1)) : 1;
  const wikimediaOffset = discoverMore ? Math.max(0, Number(cursor.wikimediaOffset || 0)) : 0;

  if (searchQueries.length === 0) {
    const singleTopic = String(query || '').trim() || topicPool[startTopicIndex];
    searchQueries = [singleTopic];
  }

  // Pure natural API discovery (Gemini discovery planner removed for fast, error-free syncing)
  const aiPlan = { usedAi: false, themeSummary: null, queries: [] };

  const activeQuery = searchQueries[0];
  const keywordsForScoring = [...searchQueries, ...dbKeywords];

  const allActiveFeeds = await db.all(`SELECT * FROM video_sources WHERE is_active = 1 AND source_type = 'rss_feed' ORDER BY created_at ASC`);
  const targetFeeds = sourceIds && sourceIds.length
    ? allActiveFeeds.filter((s) => sourceIds.includes(s.id))
    : allActiveFeeds;

  const sourceNames = [];
  if (includeOpenSources && !(sourceIds && sourceIds.length)) {
    sourceNames.push('Wikimedia Commons', 'Internet Archive');
  }
  for (const f of targetFeeds) sourceNames.push(f.name);

  const jobId = randomId('job');
  await db.run(
    `INSERT INTO discovery_jobs (id, trigger_type, status, sources_json, target_count, started_at, created_by)
     VALUES (?, ?, 'running', ?, ?, datetime('now'), ?)`,
    [jobId, triggerType, JSON.stringify(sourceNames), targetCount, userId],
  );

  let discoveredCount = 0;
  let duplicateCount = 0;
  let errorCount = 0;
  let autoDownloadedCount = 0;
  const discoveredVideoIds = [];
  const sourceReports = {};

  async function ingestBatch(label, res) {
    if (!res.ok) {
      errorCount += 1;
      sourceReports[label] = { status: 'error', discovered: 0, duplicates: 0, error: res.error };
      return;
    }
    let srcDisc = 0;
    let srcDup = 0;
    for (const candidate of res.videos) {
      if (discoveredCount >= targetCount) break;
      const ing = await ingestDownloadableVideo(db, config, candidate, {
        categories,
        targetKeywords: keywordsForScoring,
        jobId,
        userId,
        fetchImpl,
      });
      if (ing.duplicate) {
        duplicateCount += 1;
        srcDup += 1;
      } else if (ing.ok) {
        discoveredCount += 1;
        srcDisc += 1;
        discoveredVideoIds.push(ing.videoId);

        // Automatically queue local download immediately on discovery (duplicate-safe)
        if (autoDownload) {
          const dlRes = await requestVideoDownload(db, config, {
            videoId: ing.videoId,
            userId,
            allowLocalhostForTests,
          });
          if (dlRes.ok && !dlRes.reused) {
            autoDownloadedCount += 1;
            if (typeof onDownloadQueued === 'function') {
              onDownloadQueued(dlRes.download.id);
            }
          }
        }
      }
    }
    sourceReports[label] = { status: 'synced', discovered: srcDisc, duplicates: srcDup, error: null };
  }

  // 1. Custom RSS Video Feeds in parallel (if any)
  if (targetFeeds.length > 0) {
    const feedResults = await Promise.all(
      targetFeeds.map(async (src) => {
        const res = await fetchRssVideoFeed({
          db,
          source: src,
          maxResults: Math.max(5, Math.ceil(targetCount / Math.max(1, sourceNames.length))),
          maxDurationSec,
          allowLocalhostForTests,
          fetchImpl,
        });
        await db.run(
          `UPDATE video_sources SET last_sync_at = datetime('now'), last_status = ?, last_error = ?, updated_at = datetime('now') WHERE id = ?`,
          [res.ok ? 'synced' : 'error', res.error || null, src.id],
        );
        return { src, res };
      }),
    );
    for (const { src, res } of feedResults) {
      if (discoveredCount >= targetCount) break;
      await ingestBatch(src.name, res);
    }
  }

  // 2. Built-in Zero-Key Open Video Discovery (Wikimedia Commons + Internet Archive in parallel!)
  // Rotates from the persistent cursor + advances page/offset so Discover More always brings new videos
  if (includeOpenSources && !(sourceIds && sourceIds.length) && discoveredCount < targetCount) {
    const startedMs = Date.now();
    const maxWaves = targetCount >= 50 ? 3 : 2;
    const waveBudgetMs = targetCount >= 50 ? 22_000 : 12_000;
    const expandedQueries = [...searchQueries];
    for (let step = 0; step < topicPool.length && expandedQueries.length < maxWaves + 2; step++) {
      const candidateTopic = topicPool[(startTopicIndex + step) % topicPool.length];
      if (!expandedQueries.includes(candidateTopic)) expandedQueries.push(candidateTopic);
    }

    // Scale waves dynamically for batch size (up to 4 waves / 36s for 100-clip batches)
    for (let i = 0; i < expandedQueries.length && i < maxWaves; i++) {
      if (discoveredCount >= targetCount) break;
      if (i > 0 && Date.now() - startedMs > waveBudgetMs) break;
      const qTerm = expandedQueries[i];
      const needed = targetCount - discoveredCount;
      const wavePage = i === 0 ? archivePage : 1;
      const waveOffset = i === 0 ? wikimediaOffset : 0;

      const waveTasks = [
        discoverFromWikimediaCommons({
          db,
          keywords: [qTerm],
          maxResults: needed,
          offset: waveOffset,
          minDurationSec,
          maxDurationSec,
          maxSizeBytes,
          fetchImpl,
          ...(urlValidator ? { urlValidator } : {}),
        }).then((res) => ({ label: `Wikimedia Commons (${qTerm})`, res })),
        discoverFromInternetArchive({
          db,
          keywords: [qTerm],
          maxResults: needed,
          page: wavePage,
          minDurationSec,
          maxDurationSec,
          maxSizeBytes,
          fetchImpl,
          ...(urlValidator ? { urlValidator } : {}),
        }).then((res) => ({ label: `Internet Archive (${qTerm})`, res })),
      ];

      const waveResults = await Promise.all(waveTasks);
      for (const { label, res } of waveResults) {
        if (discoveredCount >= targetCount) break;
        await ingestBatch(label, res);
      }
    }
  }

  // Advance persistent discovery cursor so the next "Discover More" fetches deeper pages & fresh topics
  const nextTopicIndex = (startTopicIndex + 2) % topicPool.length;
  const nextArchivePage = archivePage >= 5 ? 1 : archivePage + 1;
  const nextWikiOffset = wikimediaOffset >= 200 ? 0 : wikimediaOffset + 50;
  await db.run(
    `INSERT INTO system_settings (key, value_json, description, updated_at)
     VALUES ('discovery_cursor', ?, 'Persistent pagination cursor for Discover More', datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`,
    [JSON.stringify({ topicIndex: nextTopicIndex, archivePage: nextArchivePage, wikimediaOffset: nextWikiOffset })],
  );

  const anySuccess = Object.values(sourceReports).some((r) => r.status === 'synced');
  const finalStatus = errorCount > 0 && !anySuccess
    ? 'failed'
    : errorCount > 0
      ? 'partial'
      : 'completed';
  const finalError = errorCount > 0
    ? Object.entries(sourceReports).filter(([, r]) => r.error).map(([k, r]) => `${k}: ${r.error}`).join(' | ')
    : null;

  await db.run(
    `UPDATE discovery_jobs
     SET status = ?, discovered_count = ?, duplicate_count = ?, error_count = ?,
         summary_json = ?, error_message = ?, finished_at = datetime('now')
     WHERE id = ?`,
    [finalStatus, discoveredCount, duplicateCount, errorCount, JSON.stringify({ query: activeQuery, seedContext, sources: sourceReports }), finalError, jobId],
  );

  if (triggerType === 'scheduled') {
    await db.run(
      `UPDATE system_settings SET value_json = ?, updated_at = datetime('now') WHERE key = 'discovery_scheduler'`,
      [JSON.stringify({ ...sched, lastScheduledRunAt: new Date().toISOString() })],
    );
  }

  return {
    jobId,
    query: activeQuery,
    relatedQueries: searchQueries,
    seedContext,
    aiPlan,
    status: finalStatus,
    discoveredCount,
    discoveredVideoIds,
    duplicateCount,
    autoDownloadedCount,
    errorCount,
    error: finalError,
    sources: sourceReports,
  };
}
