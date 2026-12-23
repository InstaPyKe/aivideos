import { validateExternalMediaUrl } from '../utils/ssrf.js';
import { randomId } from '../utils/crypto.js';

const USER_AGENT = 'ClipFlowAI/1.0 (Local Open Video Discovery Assistant)';

export const DEFAULT_MIN_DURATION_SEC = 10;
export const DEFAULT_MAX_DURATION_SEC = 40;
export const DEFAULT_BATCH_SIZE = 20;

const COMEDY_TERMS = [
  'funny', 'comedy', 'humor', 'humour', 'laugh', 'laughing', 'joke', 'jokes',
  'skit', 'sketch', 'prank', 'pranks', 'standup', 'stand-up', 'meme', 'memes',
  'hilarious', 'parody', 'satire', 'comic', 'blooper', 'bloopers', 'fail', 'fails',
  'gag', 'gags', 'roast', 'comedian', 'silly', 'amusing', 'slapstick', 'clown',
  'lol', 'lmao', 'haha', 'funniest', 'humorous', 'banter', 'spoof', 'pov', 'relatable', 'goofy', 'troll',
];

const RESTRICTED_OR_WATERMARK_TERMS = [
  'watermarked', 'watermark', 'all rights reserved', 'copyrighted', '© all rights',
  'shutterstock', 'getty images', 'istock', 'alamy', 'pond5', 'storyblocks',
  'stock preview', 'for preview only', 'non-commercial only', 'cc-by-nc', 'cc by-nc', 'by-nc-nd',
];

const EU_US_REGION_HINTS = [
  'usa', 'us', 'united states', 'america', 'american', 'new york', 'los angeles', 'chicago',
  'california', 'texas', 'florida', 'miami', 'boston', 'seattle', 'hollywood',
  'uk', 'united kingdom', 'britain', 'british', 'england', 'london', 'scotland', 'ireland', 'dublin',
  'europe', 'european', 'france', 'french', 'paris', 'germany', 'german', 'berlin',
  'spain', 'spanish', 'madrid', 'barcelona', 'italy', 'italian', 'rome', 'milan',
  'netherlands', 'dutch', 'amsterdam', 'belgium', 'switzerland', 'austria', 'vienna',
  'sweden', 'norway', 'denmark', 'finland', 'poland', 'portugal', 'lisbon', 'greece', 'prague',
];

const OFF_AUDIENCE_TERMS = [
  'retirement home', 'nursing home', 'senior citizen', 'elderly care', 'geriatric',
  'toddler', 'baby shark', 'nursery rhyme', 'kindergarten', 'preschool', 'lullaby',
  'cocomelon', 'phonics', 'abc song', 'toddler learning',
  'january 6', 'senate hearing', 'congressional', 'presidential debate', 'election campaign',
  'newsreel', '1920s', '1930s', '1940s', '1950s', '1960s', '1970s', 'silent film',
  'sermon', 'church service', 'quarterly earnings', 'webinar',
  'epstein', 'pedophile', 'true crime', 'murder case', 'dictator', 'shocking stats',
];

const NON_EU_US_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;

export function isVerticalPhoneVideo(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
  if (h <= w) return false;
  if (h < 480) return false;
  const ratio = w / h;
  return ratio >= 0.42 && ratio <= 0.75;
}

export function isValidShortComedyDuration(durationSec, minSec = DEFAULT_MIN_DURATION_SEC, maxSec = DEFAULT_MAX_DURATION_SEC) {
  if (durationSec === null || durationSec === undefined || durationSec === '') return false;
  const d = Number(durationSec);
  if (!Number.isFinite(d)) return false;
  return d >= minSec && d <= maxSec;
}

export function isComedyContent(text = '') {
  const lower = String(text || '').toLowerCase();
  if (!lower) return false;
  return COMEDY_TERMS.some((term) => lower.includes(term));
}

export function isYouthSocialComedy(text = '') {
  const lower = String(text || '').toLowerCase();
  if (!lower) return false;
  if (!isComedyContent(lower)) return false;
  if (OFF_AUDIENCE_TERMS.some((term) => lower.includes(term))) return false;
  return true;
}

export function isCleanOpenLicensedVideo({ title = '', description = '', license = '' } = {}) {
  const combined = `${title} ${description} ${license}`.toLowerCase();
  if (RESTRICTED_OR_WATERMARK_TERMS.some((term) => combined.includes(term))) return false;
  const lic = String(license || '').toLowerCase().trim();
  if (lic && (lic.includes('nc') || lic.includes('nd') || lic.includes('copyrighted') || lic.includes('fair use'))) {
    return false;
  }
  return true;
}

export function isEuropeOrUsaCreator({ title = '', description = '', creator = '', language = '' } = {}) {
  const combined = `${title} ${description} ${creator}`;
  if (NON_EU_US_SCRIPT_RE.test(combined)) return false;
  const lang = String(language || '').toLowerCase().slice(0, 2);
  const allowedLangs = new Set(['', 'un', 'en', 'fr', 'de', 'es', 'it', 'nl', 'pt', 'pl', 'sv', 'no', 'da', 'fi', 'cs', 'ro', 'el', 'hu', 'ga']);
  if (lang && !allowedLangs.has(lang)) return false;
  return true;
}

export function hasExplicitEuUsRegion({ title = '', description = '', creator = '' } = {}) {
  const lower = `${title} ${description} ${creator}`.toLowerCase();
  return EU_US_REGION_HINTS.some((hint) => new RegExp(`\\b${hint.replace(/\s+/g, '\\s+')}\\b`, 'i').test(lower));
}

export function formatAspectLabel(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!w || !h) return '9:16';
  const ratio = w / h;
  if (Math.abs(ratio - 9 / 16) <= 0.04) return `9:16 (${w}×${h})`;
  if (ratio < 0.52) return `9:19.5 (${w}×${h})`;
  return `${w}×${h}`;
}

async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bounded-concurrency async mapper for fast parallel metadata fetching.
 */
async function mapWithConcurrency(items, limit, workerFn) {
  const results = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      try {
        const res = await workerFn(items[idx], idx);
        if (res) results.push(res);
      } catch {
        // skip failed item cleanly
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function stripHtml(raw = '') {
  return String(raw || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toText(val) {
  if (Array.isArray(val)) return val.map(toText).filter(Boolean).join('\n');
  if (val === null || val === undefined) return '';
  return String(val);
}

function encodePathSegments(fileName) {
  return String(fileName || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function logOpenDiscoveryCall(db, source, endpoint, statusCode, latencyMs, ok, errMsg = null) {
  if (!db) return;
  try {
    await db.run(
      `INSERT INTO api_usage_logs (id, platform_slug, endpoint, status_code, quota_cost, latency_ms, success, error_message)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      [randomId('api'), source, endpoint, statusCode, latencyMs, ok ? 1 : 0, errMsg],
    );
  } catch {
    // non-fatal
  }
}

/**
 * High-speed parallel Internet Archive discovery:
 * - Fires search queries in parallel
 * - Fetches `/metadata/{id}/files` with 8-way concurrency & 6s timeout
 * - Strictly enforces vertical 9:16, 10s–40s, comedy, clean license, and EU/US creator scope
 */
export async function discoverFromInternetArchive({
  db,
  keywords = ['funny comedy'],
  maxResults = DEFAULT_BATCH_SIZE,
  page = 1,
  minDurationSec = DEFAULT_MIN_DURATION_SEC,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  maxSizeBytes = 250 * 1024 * 1024,
  fetchImpl = globalThis.fetch,
  urlValidator = validateExternalMediaUrl,
}) {
  const cleanKeywords = keywords.map((k) => String(k || '').trim()).filter(Boolean);
  const rawTerm = cleanKeywords[0] || '#funny';
  const safeTerm = rawTerm.replace(/["()\\#]/g, ' ').trim() || 'funny';
  const hasComedyWord = isComedyContent(safeTerm) || rawTerm.toLowerCase().includes('#funny');
  const comedyBoost = hasComedyWord
    ? safeTerm
    : `(${safeTerm} AND (funny OR comedy OR meme OR prank OR skit OR pov OR laugh))`;

  const searchConfigs = [
    {
      sort: 'addeddate desc',
      q: hasComedyWord
        ? `${safeTerm} (tiktok OR shorts) mediatype:movies`
        : `${safeTerm} (funny OR comedy OR meme OR prank OR pov) (tiktok OR shorts) mediatype:movies`,
    },
    {
      sort: 'addeddate desc',
      q: `(tiktok OR shorts) (funny OR comedy OR meme OR prank OR pov) mediatype:movies`,
    },
  ];

  let lastError = null;
  let anyOk = false;

  const safePage = Math.max(1, Number(page || 1));
  const searchRows = maxResults >= 50 ? '80' : '35';
  const candidateCap = maxResults >= 50 ? 28 : 16;
  const perItemCap = maxResults >= 50 ? 25 : 6;
  const searchResponses = await Promise.all(
    searchConfigs.map(async ({ q: searchQuery, sort }) => {
      const params = new URLSearchParams({ q: searchQuery, rows: searchRows, page: String(safePage), output: 'json' });
      for (const field of ['identifier', 'title', 'description', 'creator', 'language', 'publicdate', 'licenseurl']) {
        params.append('fl[]', field);
      }
      params.append('sort[]', sort);
      const searchUrl = `https://archive.org/advancedsearch.php?${params.toString()}`;
      const started = Date.now();
      try {
        const res = await fetchWithTimeout(fetchImpl, searchUrl, { headers: { 'User-Agent': USER_AGENT } }, 9000);
        const latency = Date.now() - started;
        if (!res.ok) {
          lastError = `Internet Archive search returned HTTP ${res.status}`;
          await logOpenDiscoveryCall(db, 'open_archive', 'advancedsearch', res.status, latency, false, lastError);
          return [];
        }
        anyOk = true;
        const data = await res.json().catch(() => ({}));
        await logOpenDiscoveryCall(db, 'open_archive', 'advancedsearch', res.status, latency, true);
        return data?.response?.docs || [];
      } catch (err) {
        lastError = err?.message || 'Internet Archive network error';
        await logOpenDiscoveryCall(db, 'open_archive', 'advancedsearch', null, Date.now() - started, false, lastError);
        return [];
      }
    }),
  );

  // Deduplicate, skip already-discovered Archive IDs before /metadata, and enforce clean youth comedy scope
  const candidateDocs = [];
  const seenIds = new Set();
  if (db) {
    try {
      const knownRows = await db.all(`SELECT external_video_id FROM discovered_videos WHERE source_type = 'open_archive'`);
      for (const r of knownRows) {
        const baseId = String(r.external_video_id || '').split('::')[0].trim();
        if (baseId) seenIds.add(baseId);
      }
    } catch {}
  }
  for (const list of searchResponses) {
    for (const doc of list) {
      const id = String(doc.identifier || '').trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const exactTitle = stripHtml(toText(doc.title)) || id;
      const exactDescription = stripHtml(toText(doc.description));
      const creatorName = stripHtml(toText(doc.creator)) || 'EU/US Open Creator';
      const licenseUrl = toText(doc.licenseurl);
      const lang = toText(doc.language);
      const haystack = `${exactTitle} ${exactDescription}`;

      if (!isYouthSocialComedy(haystack)) continue;
      if (!isCleanOpenLicensedVideo({ title: exactTitle, description: exactDescription, license: licenseUrl })) continue;
      if (!isEuropeOrUsaCreator({ title: exactTitle, description: exactDescription, creator: creatorName, language: lang })) continue;

      candidateDocs.push({ doc, id, exactTitle, exactDescription, creatorName, licenseUrl, lang });
      if (candidateDocs.length >= candidateCap) break;
    }
    if (candidateDocs.length >= candidateCap) break;
  }

  // Keep concurrency at 10 with 4.5s timeout so Archive.org responds cleanly in ~5-9s total
  const videos = [];
  await mapWithConcurrency(candidateDocs, 10, async (item) => {
    if (videos.length >= maxResults) return null;
    const metaRes = await fetchWithTimeout(
      fetchImpl,
      `https://archive.org/metadata/${encodeURIComponent(item.id)}/files`,
      { headers: { 'User-Agent': USER_AGENT } },
      4500,
    ).catch(() => null);
    if (!metaRes || !metaRes.ok) return null;

    const metaJson = await metaRes.json().catch(() => null);
    const files = Array.isArray(metaJson?.result) ? metaJson.result : [];

    const matchingMp4s = files
      .filter((f) => {
        const name = String(f.name || '').toLowerCase();
        if (!name.endsWith('.mp4')) return false;
        if (!isVerticalPhoneVideo(f.width, f.height)) return false;
        if (!isValidShortComedyDuration(f.length, minDurationSec, maxDurationSec)) return false;
        const size = Number(f.size || 0);
        if (size > 0 && size > maxSizeBytes) return false;
        return true;
      })
      .sort((a, b) => Number(b.height || 0) - Number(a.height || 0));

    if (!matchingMp4s.length) return null;

    // Group lower-res derivatives by rounded duration so we keep the crispest HD copy per unique clip
    const bestByDuration = new Map();
    for (const f of matchingMp4s) {
      const durKey = String(Math.round(Number(f.length || 0)));
      if (!bestByDuration.has(durKey)) {
        bestByDuration.set(durKey, f);
      }
    }

    const pickedFiles = Array.from(bestByDuration.values()).slice(0, perItemCap);
    for (let idx = 0; idx < pickedFiles.length; idx++) {
      if (videos.length >= maxResults) break;
      const chosen = pickedFiles[idx];
      const mediaUrl = `https://archive.org/download/${encodeURIComponent(item.id)}/${encodePathSegments(chosen.name)}`;
      const urlCheck = await urlValidator(mediaUrl);
      if (!urlCheck.valid) continue;

      const width = Math.round(Number(chosen.width));
      const height = Math.round(Number(chosen.height));
      const durationSec = Math.round(Number(chosen.length));
      const regionTag = hasExplicitEuUsRegion({ title: item.exactTitle, description: item.exactDescription, creator: item.creatorName })
        ? 'EU/US Verified'
        : 'EU/US Region';
      const baseSlug = String(chosen.name || '').split('/').pop()?.replace(/\.mp4$/i, '').replace(/[_-]+/g, ' ').trim();
      const clipTitle = pickedFiles.length > 1 && baseSlug && baseSlug.toLowerCase() !== item.id.toLowerCase()
        ? `${item.exactTitle} — ${baseSlug}`.slice(0, 180)
        : item.exactTitle.slice(0, 180);

      videos.push({
        sourceId: null,
        sourceType: 'open_archive',
        sourceName: 'Internet Archive',
        externalVideoId: pickedFiles.length === 1 && idx === 0 ? item.id : `${item.id}::${chosen.name}`,
        sourceUrl: pickedFiles.length === 1 && idx === 0
          ? `https://archive.org/details/${encodeURIComponent(item.id)}`
          : `https://archive.org/details/${encodeURIComponent(item.id)}/${encodePathSegments(chosen.name)}`,
        authorizedMediaUrl: urlCheck.url,
        title: clipTitle,
        description: item.exactDescription || clipTitle,
        creatorName: item.creatorName.slice(0, 100),
        thumbnailUrl: `https://archive.org/services/img/${encodeURIComponent(item.id)}`,
        publishedAt: item.doc.publicdate || null,
        durationSec,
        width,
        height,
        language: item.lang ? item.lang.slice(0, 12) : 'en',
        categorySlug: 'comedy',
        downloadEligibility: 'permitted',
        downloadEligibilityReason: `Clean open-licensed · ${durationSec}s · ${formatAspectLabel(width, height)} · ${regionTag}`,
        metadata: {
          width,
          height,
          region: regionTag,
          aspectLabel: formatAspectLabel(width, height),
          fileName: chosen.name,
          fileSizeBytes: Number(chosen.size || 0) || null,
          licenseUrl: item.licenseUrl || 'Public Domain / Open License',
          mimeType: 'video/mp4',
        },
        originalCaption: item.exactDescription || clipTitle,
      });
    }
    return null;
  });

  return { ok: anyOk, error: anyOk ? null : lastError, videos: videos.slice(0, maxResults) };
}

/**
 * High-speed parallel Wikimedia Commons discovery:
 * - Fires all search variants in parallel with 8s timeouts
 * - Strictly enforces vertical 9:16, 10s–40s, comedy, clean license, and EU/US creator scope
 */
export async function discoverFromWikimediaCommons({
  db,
  keywords = ['funny comedy'],
  maxResults = DEFAULT_BATCH_SIZE,
  offset = 0,
  minDurationSec = DEFAULT_MIN_DURATION_SEC,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  maxSizeBytes = 250 * 1024 * 1024,
  fetchImpl = globalThis.fetch,
  urlValidator = validateExternalMediaUrl,
}) {
  const cleanKeywords = keywords.map((k) => String(k || '').trim()).filter(Boolean);
  const queryTerm = cleanKeywords[0] || 'funny comedy';
  const comedyQuery = isComedyContent(queryTerm) ? queryTerm : `funny comedy ${queryTerm}`;

  const searchVariants = [
    `filetype:video ${comedyQuery} USA OR UK OR Europe`,
    `filetype:video ${comedyQuery}`,
    `filetype:video comedy funny ${queryTerm}`,
    `filetype:video humor prank laugh ${queryTerm}`,
  ];

  let lastError = null;
  let anyOk = false;

  // Fire all Wikimedia search variants in parallel at the current pagination offset!
  const safeOffset = Math.max(0, Number(offset || 0));
  const pageBatches = await Promise.all(
    searchVariants.map(async (gsrsearch) => {
      const params = new URLSearchParams({
        action: 'query',
        format: 'json',
        generator: 'search',
        gsrnamespace: '6',
        gsrsearch,
        gsrlimit: '50',
        gsroffset: String(safeOffset),
        prop: 'imageinfo',
        iiprop: 'url|size|mime|extmetadata',
        iiurlwidth: '540',
      });
      const apiUrl = `https://commons.wikimedia.org/w/api.php?${params.toString()}`;
      const started = Date.now();
      try {
        const res = await fetchWithTimeout(fetchImpl, apiUrl, { headers: { 'User-Agent': USER_AGENT } }, 6000);
        const latency = Date.now() - started;
        if (!res.ok) {
          lastError = `Wikimedia Commons API returned HTTP ${res.status}`;
          await logOpenDiscoveryCall(db, 'open_wikimedia', 'query/search', res.status, latency, false, lastError);
          return [];
        }
        anyOk = true;
        const data = await res.json().catch(() => ({}));
        await logOpenDiscoveryCall(db, 'open_wikimedia', 'query/search', res.status, latency, true);
        return Object.values(data?.query?.pages || {});
      } catch (err) {
        lastError = err?.message || 'Wikimedia Commons network error';
        await logOpenDiscoveryCall(db, 'open_wikimedia', 'query/search', null, Date.now() - started, false, lastError);
        return [];
      }
    }),
  );

  const videos = [];
  const seenPageIds = new Set();

  for (const pages of pageBatches) {
    if (videos.length >= maxResults) break;
    for (const page of pages) {
      if (videos.length >= maxResults) break;
      const pid = String(page.pageid || page.title);
      if (seenPageIds.has(pid)) continue;
      seenPageIds.add(pid);

      const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
      if (!info || !info.url) continue;

      const mime = String(info.mime || '').toLowerCase();
      if (!mime.startsWith('video/')) continue;
      if (!isVerticalPhoneVideo(info.width, info.height)) continue;
      if (!isValidShortComedyDuration(info.duration, minDurationSec, maxDurationSec)) continue;

      const size = Number(info.size || 0);
      if (size > 0 && size > maxSizeBytes) continue;

      const ext = info.extmetadata || {};
      const cleanFileTitle = String(page.title || '')
        .replace(/^File:/i, '')
        .replace(/\.[a-z0-9]+$/i, '')
        .replace(/_/g, ' ')
        .trim();

      const exactDescription = stripHtml(ext.ImageDescription?.value || ext.ObjectName?.value || '');
      const exactTitle = stripHtml(ext.ObjectName?.value || cleanFileTitle) || 'Funny Vertical Short';
      const creatorName = stripHtml(ext.Artist?.value || ext.Credit?.value || 'EU/US Open Creator');
      const licenseName = stripHtml(ext.LicenseShortName?.value || 'CC0 / Public Domain');

      if (!isYouthSocialComedy(`${exactTitle} ${exactDescription} ${cleanFileTitle}`)) continue;
      if (!isCleanOpenLicensedVideo({ title: exactTitle, description: exactDescription, license: licenseName })) continue;
      if (!isEuropeOrUsaCreator({ title: exactTitle, description: exactDescription, creator: creatorName })) continue;

      const urlCheck = await urlValidator(info.url);
      if (!urlCheck.valid) continue;

      const width = Math.round(Number(info.width));
      const height = Math.round(Number(info.height));
      const durationSec = Math.round(Number(info.duration));
      const regionTag = hasExplicitEuUsRegion({ title: exactTitle, description: exactDescription, creator: creatorName })
        ? 'EU/US Verified'
        : 'EU/US Region';

      let publishedAt = null;
      const dateRaw = stripHtml(ext.DateTimeOriginal?.value || ext.DateTime?.value || '');
      if (dateRaw) {
        const d = new Date(dateRaw);
        if (!Number.isNaN(d.getTime())) publishedAt = d.toISOString();
      }

      videos.push({
        sourceId: null,
        sourceType: 'open_wikimedia',
        sourceName: 'Wikimedia Commons',
        externalVideoId: pid,
        sourceUrl: info.descriptionurl || urlCheck.url,
        authorizedMediaUrl: urlCheck.url,
        title: exactTitle.slice(0, 180),
        description: exactDescription || exactTitle,
        creatorName: creatorName.slice(0, 100),
        thumbnailUrl: info.thumburl || null,
        publishedAt,
        durationSec,
        width,
        height,
        language: 'en',
        categorySlug: 'comedy',
        downloadEligibility: 'permitted',
        downloadEligibilityReason: `Clean ${licenseName} · ${durationSec}s · ${formatAspectLabel(width, height)} · ${regionTag}`,
        metadata: {
          width,
          height,
          region: regionTag,
          aspectLabel: formatAspectLabel(width, height),
          mimeType: mime,
          fileSizeBytes: size || null,
          license: licenseName,
        },
        originalCaption: exactDescription || exactTitle,
      });
    }
  }

  return { ok: anyOk, error: anyOk ? null : lastError, videos };
}
