import { validateExternalMediaUrl } from '../utils/ssrf.js';
import { randomId, sha256Hex } from '../utils/crypto.js';

const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|ogv|mkv)(?:[?#]|$)/i;

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripHtmlTags(str = '') {
  return decodeXmlEntities(str)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getTagContent(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const m = block.match(re);
    if (m && m[1]) {
      const cleaned = stripHtmlTags(m[1]);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function parseAttributes(tagStr = '') {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tagStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function parseDurationString(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function isDirectVideoMedia(url, mimeType = '', medium = '') {
  if (!url) return false;
  const mime = String(mimeType || '').toLowerCase();
  const med = String(medium || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  if (med === 'video' && /^https?:\/\//i.test(url)) return true;
  if (VIDEO_EXT_RE.test(url)) return true;
  return false;
}

/**
 * Parses an RSS 2.0 or Atom XML string and extracts ONLY entries that include
 * a direct downloadable video URL (MP4/WebM/MOV/etc.).
 */
export function parseVideoFeedXml(xmlText, feedMeta = {}) {
  const xml = String(xmlText || '');
  const feedTitle = feedMeta.name || getTagContent(xml.split(/<item\b|<entry\b/i)[0] || '', ['title']) || 'RSS Video Feed';

  const itemBlocks = [];
  const itemRe = /<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi;
  let match;
  while ((match = itemRe.exec(xml)) !== null) {
    itemBlocks.push(match[1]);
  }

  const videos = [];

  for (const block of itemBlocks) {
    let mediaUrl = null;
    let mediaMime = '';
    let durationSec = null;
    let mediaWidth = null;
    let mediaHeight = null;

    // 1. Check <enclosure ...>, <media:content ...>, <link rel="enclosure" ...>
    const mediaTagRe = /<(enclosure|media:content|link)\b([^>]*)\/?>/gi;
    let mTag;
    while ((mTag = mediaTagRe.exec(block)) !== null) {
      const tagName = mTag[1].toLowerCase();
      const attrs = parseAttributes(mTag[2]);

      if (tagName === 'link' && (attrs.rel || '').toLowerCase() !== 'enclosure') {
        continue;
      }

      const candidateUrl = attrs.url || attrs.href || '';
      if (isDirectVideoMedia(candidateUrl, attrs.type, attrs.medium)) {
        mediaUrl = candidateUrl;
        mediaMime = attrs.type || '';
        if (attrs.duration && /^\d+$/.test(attrs.duration)) {
          durationSec = Number(attrs.duration);
        }
        if (attrs.width && /^\d+$/.test(attrs.width)) mediaWidth = Number(attrs.width);
        if (attrs.height && /^\d+$/.test(attrs.height)) mediaHeight = Number(attrs.height);
        break;
      }
    }

    if (!mediaUrl) continue; // Skip non-video or non-downloadable entries strictly

    // 2. Thumbnail
    let thumbnailUrl = null;
    const thumbRe = /<(media:thumbnail|itunes:image)\b([^>]*)\/?>/gi;
    const tMatch = thumbRe.exec(block);
    if (tMatch) {
      const tAttrs = parseAttributes(tMatch[2]);
      thumbnailUrl = tAttrs.url || tAttrs.href || null;
    }

    // 3. Metadata
    const title = getTagContent(block, ['title']) || 'Untitled Feed Video';
    const description = getTagContent(block, ['itunes:summary', 'media:description', 'description', 'summary', 'content:encoded', 'content']) || '';
    const creatorName = getTagContent(block, ['dc:creator', 'itunes:author', 'author', 'name']) || feedTitle;
    const pubRaw = getTagContent(block, ['pubDate', 'published', 'updated', 'dc:date']);
    let publishedAt = null;
    if (pubRaw) {
      const parsedDate = new Date(pubRaw);
      if (!Number.isNaN(parsedDate.getTime())) publishedAt = parsedDate.toISOString();
    }

    if (durationSec === null) {
      durationSec = parseDurationString(getTagContent(block, ['itunes:duration', 'duration']));
    }

    // Link to page (or fallback to direct mediaUrl)
    let pageLink = getTagContent(block, ['link']);
    if (!pageLink) {
      const atomLink = block.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i);
      pageLink = atomLink ? decodeXmlEntities(atomLink[1]) : '';
    }
    const sourceUrl = /^https?:\/\//i.test(pageLink) ? pageLink : mediaUrl;
    const guid = getTagContent(block, ['guid', 'id']) || mediaUrl;

    videos.push({
      sourceId: feedMeta.id || null,
      sourceType: 'rss_feed',
      sourceName: feedTitle,
      externalVideoId: guid.slice(0, 240),
      sourceUrl,
      authorizedMediaUrl: mediaUrl,
      title: title.slice(0, 180),
      description,
      creatorName: creatorName.slice(0, 100),
      thumbnailUrl,
      publishedAt,
      durationSec,
      width: mediaWidth,
      height: mediaHeight,
      language: 'unknown',
      categorySlug: feedMeta.categorySlug || null,
      downloadEligibility: 'permitted',
      downloadEligibilityReason: 'Direct video media enclosure from your configured RSS feed — ready to save to local downloads/.',
      metadata: {
        feedName: feedTitle,
        feedUrl: feedMeta.url || null,
        mimeType: mediaMime || null,
      },
      originalCaption: description || title,
    });
  }

  return videos;
}

/**
 * Fetches an RSS/Atom video feed safely (with SSRF check and usage logging)
 * and returns only directly downloadable video items.
 */
export async function fetchRssVideoFeed({ db, source, maxResults = 20, maxDurationSec = 600, allowLocalhostForTests = false, fetchImpl = globalThis.fetch }) {
  const urlCheck = await validateExternalMediaUrl(source.url, { allowLocalhostForTests });
  if (!urlCheck.valid) {
    return { ok: false, error: `Blocked feed URL: ${urlCheck.reason}`, videos: [] };
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetchImpl(urlCheck.url, {
      method: 'GET',
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const latency = Date.now() - started;

    if (db) {
      await db.run(
        `INSERT INTO api_usage_logs (id, platform_slug, endpoint, status_code, quota_cost, latency_ms, success, error_message)
         VALUES (?, 'rss_feed', ?, ?, 1, ?, ?, ?)`,
        [randomId('api'), source.name || source.url, res.status, latency, res.ok ? 1 : 0, res.ok ? null : `HTTP ${res.status}`],
      );
    }

    if (!res.ok) {
      return { ok: false, error: `Feed returned HTTP ${res.status}`, videos: [] };
    }

    const xmlText = await res.text();
    const parsed = parseVideoFeedXml(xmlText, {
      id: source.id,
      name: source.name,
      url: source.url,
      categorySlug: source.category_slug,
    });

    // Validate each discovered media URL against SSRF guard and strict 10s–40s short duration when provided
    const validVideos = [];
    for (const v of parsed) {
      if (v.durationSec !== null && (v.durationSec < 10 || v.durationSec > maxDurationSec)) continue;
      const mCheck = await validateExternalMediaUrl(v.authorizedMediaUrl, { allowLocalhostForTests });
      if (!mCheck.valid) continue;
      v.authorizedMediaUrl = mCheck.url;
      validVideos.push(v);
      if (validVideos.length >= maxResults) break;
    }

    return { ok: true, error: null, videos: validVideos };
  } catch (err) {
    clearTimeout(timer);
    const msg = err?.name === 'AbortError' ? 'Feed request timed out' : (err?.message || 'Failed to fetch RSS feed');
    if (db) {
      await db.run(
        `INSERT INTO api_usage_logs (id, platform_slug, endpoint, status_code, quota_cost, latency_ms, success, error_message)
         VALUES (?, 'rss_feed', ?, NULL, 1, ?, 0, ?)`,
        [randomId('api'), source.name || source.url, Date.now() - started, msg],
      );
    }
    return { ok: false, error: msg, videos: [] };
  }
}

/**
 * Validates and prepares a direct MP4/WebM/MOV video URL for immediate import into the download queue.
 */
export async function buildDirectVideoCandidate({
  url,
  title = '',
  description = '',
  creatorName = '',
  categorySlug = null,
  thumbnailUrl = null,
  allowLocalhostForTests = false,
  fetchImpl = globalThis.fetch,
}) {
  const urlCheck = await validateExternalMediaUrl(url, { allowLocalhostForTests });
  if (!urlCheck.valid) {
    return { ok: false, error: `Invalid or blocked video URL: ${urlCheck.reason}` };
  }

  let detectedMime = '';
  let contentLength = null;
  const hasVideoExt = VIDEO_EXT_RE.test(urlCheck.url);

  // Run a quick HEAD check when possible to verify the URL serves a real video file
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const headRes = await fetchImpl(urlCheck.url, { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    clearTimeout(timer);

    if (headRes.ok) {
      detectedMime = (headRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const cl = Number(headRes.headers.get('content-length') || 0);
      if (cl > 0) contentLength = cl;

      if (detectedMime && !detectedMime.startsWith('video/') && detectedMime !== 'application/octet-stream' && !hasVideoExt) {
        return {
          ok: false,
          error: `URL returned "${detectedMime}" instead of a direct video file (MP4/WebM/MOV). Paste a direct media file URL or add an RSS video feed.`,
        };
      }
    } else if (!hasVideoExt && (headRes.status === 404 || headRes.status === 403 || headRes.status === 410)) {
      return { ok: false, error: `Video URL returned HTTP ${headRes.status} and is not accessible.` };
    }
  } catch {
    // Some CDNs block HEAD requests; allow if the URL has an explicit direct video file extension
    if (!hasVideoExt) {
      return {
        ok: false,
        error: 'Could not verify this URL as a direct video file. Please provide a direct .mp4, .webm, .mov, .m4v, .ogv, or .mkv video URL.',
      };
    }
  }

  const parsedUrl = new URL(urlCheck.url);
  const fileBase = decodeURIComponent(parsedUrl.pathname.split('/').pop() || 'Direct Video')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();

  const cleanTitle = (title || fileBase || 'Direct Video').slice(0, 180);
  const cleanDesc = String(description || '').trim();
  const extId = await sha256Hex(urlCheck.url);

  return {
    ok: true,
    video: {
      sourceId: null,
      sourceType: 'direct_url',
      sourceName: parsedUrl.hostname,
      externalVideoId: extId.slice(0, 32),
      sourceUrl: urlCheck.url,
      authorizedMediaUrl: urlCheck.url,
      title: cleanTitle,
      description: cleanDesc,
      creatorName: (creatorName || parsedUrl.hostname).slice(0, 100),
      thumbnailUrl: thumbnailUrl || null,
      publishedAt: new Date().toISOString(),
      durationSec: null,
      language: 'unknown',
      categorySlug,
      downloadEligibility: 'permitted',
      downloadEligibilityReason: 'Direct video URL ready for local download into your downloads/ folder.',
      metadata: {
        mimeType: detectedMime || null,
        contentLength,
      },
      originalCaption: cleanDesc || cleanTitle,
    },
  };
}
