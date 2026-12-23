import { sha256Hex } from '../utils/crypto.js';

const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'si', 'feature', 'fbclid', 'gclid', 'igshid', 's', 't', 'pp', 'ref',
];

/**
 * Canonicalizes video URLs across platforms to catch reposted/tracking-tagged links.
 */
export function normalizeSourceUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    const host = u.hostname.toLowerCase().replace(/^www\./, '');

    // Canonicalize YouTube short links & Shorts URLs
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      if (id) return `https://youtube.com/watch?v=${id}`;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (u.pathname.startsWith('/shorts/')) {
        const id = u.pathname.split('/')[2];
        if (id) return `https://youtube.com/watch?v=${id}`;
      }
      const v = u.searchParams.get('v');
      if (v) return `https://youtube.com/watch?v=${v}`;
    }

    // Canonicalize twitter.com -> x.com
    const cleanHost = host === 'twitter.com' || host === 'mobile.twitter.com' ? 'x.com' : host;
    for (const p of TRACKING_PARAMS) {
      u.searchParams.delete(p);
    }
    const cleanPath = u.pathname.replace(/\/+$/, '') || '/';
    const qs = u.searchParams.toString();
    return `https://${cleanHost}${cleanPath}${qs ? `?${qs}` : ''}`;
  } catch {
    return String(rawUrl).trim().toLowerCase();
  }
}

/**
 * Normalizes a caption or title+description for duplicate text detection.
 */
export function normalizeCaptionText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[@#][a-z0-9_]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function computeCaptionHash(text) {
  const norm = normalizeCaptionText(text);
  if (norm.length < 24) return null; // Too short to reliably fingerprint
  return sha256Hex(norm);
}

/**
 * Token Jaccard similarity for near-duplicate caption detection.
 */
export function captionSimilarity(textA, textB) {
  const normA = normalizeCaptionText(textA);
  const normB = normalizeCaptionText(textB);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = new Set(normA.split(' ').filter((w) => w.length > 2));
  const setB = new Set(normB.split(' ').filter((w) => w.length > 2));
  if (setA.size < 4 || setB.size < 4) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes a deterministic 64-bit structural perceptual hash across 65 evenly spaced
 * byte windows of a downloaded media buffer (fast, zero-dependency, suitable for
 * detecting identical/re-containerized permitted media files).
 */
export function computeMediaPerceptualHash(uint8Array) {
  if (!uint8Array || uint8Array.length < 128) return null;
  const buckets = 65;
  const step = Math.floor(uint8Array.length / buckets);
  const means = new Float64Array(buckets);

  for (let i = 0; i < buckets; i++) {
    const start = i * step;
    const end = Math.min(uint8Array.length, start + Math.min(step, 4096));
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += uint8Array[j];
    }
    means[i] = sum / Math.max(1, end - start);
  }

  let bits = '';
  for (let i = 0; i < 64; i++) {
    bits += means[i] >= means[i + 1] ? '1' : '0';
  }

  let hex = '';
  for (let i = 0; i < 64; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

export function hammingDistanceHex(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== hexB.length) return Infinity;
  let dist = 0;
  for (let i = 0; i < hexA.length; i++) {
    let x = parseInt(hexA[i], 16) ^ parseInt(hexB[i], 16);
    while (x) {
      dist += x & 1;
      x >>= 1;
    }
  }
  return dist;
}

/**
 * Checks whether a candidate video already exists in the database (including hidden, skipped,
 * downloaded, or posted videos — never re-discovering previously seen items) by:
 * 1. Source type + external_video_id
 * 2. Normalized source URL
 * 3. Direct media URL (exact or normalized) across discovered_videos and video_downloads
 * 4. Exact normalized caption hash
 * 5. Normalized short-title + similar duration (±2s)
 * 6. Media SHA-256 fingerprint or perceptual hash (Hamming <= 4)
 * 7. Near-duplicate caption text similarity (>= 0.85)
 */
export async function detectDuplicateVideo(db, candidate) {
  const normalizedUrl = normalizeSourceUrl(candidate.sourceUrl);
  const normalizedMediaUrl = candidate.authorizedMediaUrl
    ? normalizeSourceUrl(candidate.authorizedMediaUrl)
    : '';
  const combinedText = `${candidate.title || ''} ${candidate.description || ''}`.trim();
  const captionHash = await computeCaptionHash(combinedText);

  // 1. Source external ID match
  const byExternalId = await db.get(
    `SELECT id, title FROM discovered_videos WHERE source_type = ? AND external_video_id = ?`,
    [candidate.sourceType || 'direct_url', String(candidate.externalVideoId)],
  );
  if (byExternalId) {
    return { isDuplicate: true, reason: 'external_video_id', existingId: byExternalId.id, normalizedUrl, captionHash };
  }

  // 2. Normalized source URL match
  if (normalizedUrl) {
    const byUrl = await db.get(
      `SELECT id, title FROM discovered_videos WHERE normalized_url = ?`,
      [normalizedUrl],
    );
    if (byUrl) {
      return { isDuplicate: true, reason: 'source_url', existingId: byUrl.id, normalizedUrl, captionHash };
    }
  }

  // 3. Direct media URL match (exact or normalized across different pages/feeds)
  if (candidate.authorizedMediaUrl) {
    const byExactMedia = await db.get(
      `SELECT id FROM discovered_videos WHERE authorized_media_url = ?`,
      [candidate.authorizedMediaUrl],
    );
    if (byExactMedia) {
      return { isDuplicate: true, reason: 'media_url', existingId: byExactMedia.id, normalizedUrl, captionHash };
    }
    if (normalizedMediaUrl) {
      const recentMedia = await db.all(
        `SELECT id, authorized_media_url FROM discovered_videos WHERE authorized_media_url IS NOT NULL ORDER BY discovered_at DESC LIMIT 400`,
      );
      for (const row of recentMedia) {
        if (normalizeSourceUrl(row.authorized_media_url) === normalizedMediaUrl) {
          return { isDuplicate: true, reason: 'normalized_media_url', existingId: row.id, normalizedUrl, captionHash };
        }
      }
    }
  }

  // 4. Exact normalized caption hash match
  if (captionHash) {
    const byCaptionHash = await db.get(
      `SELECT id, title FROM discovered_videos WHERE caption_norm_hash = ?`,
      [captionHash],
    );
    if (byCaptionHash) {
      return { isDuplicate: true, reason: 'caption_hash', existingId: byCaptionHash.id, normalizedUrl, captionHash };
    }
  }

  // 5. Short-title + duration match (catches short-titled comedy clips under 24 chars)
  const normTitle = normalizeCaptionText(candidate.title || '');
  if (normTitle.length >= 6) {
    const recentTitles = await db.all(
      `SELECT id, title, duration_sec FROM discovered_videos ORDER BY discovered_at DESC LIMIT 300`,
    );
    for (const row of recentTitles) {
      if (normalizeCaptionText(row.title || '') !== normTitle) continue;
      const candDur = candidate.durationSec;
      const rowDur = row.duration_sec;
      const durMatches =
        candDur === null || candDur === undefined || rowDur === null || rowDur === undefined
          ? true
          : Math.abs(Number(candDur) - Number(rowDur)) <= 2;
      if (durMatches) {
        return { isDuplicate: true, reason: 'title_and_duration', existingId: row.id, normalizedUrl, captionHash };
      }
    }
  }

  // 6. Media fingerprint or perceptual hash match
  if (candidate.mediaFingerprint) {
    const byFp = await db.get(
      `SELECT id FROM discovered_videos WHERE media_fingerprint = ?`,
      [candidate.mediaFingerprint],
    );
    if (byFp) {
      return { isDuplicate: true, reason: 'media_fingerprint', existingId: byFp.id, normalizedUrl, captionHash };
    }
  }

  if (candidate.perceptualHash) {
    const recentHashes = await db.all(
      `SELECT id, perceptual_hash FROM discovered_videos WHERE perceptual_hash IS NOT NULL ORDER BY discovered_at DESC LIMIT 300`,
    );
    for (const row of recentHashes) {
      if (hammingDistanceHex(candidate.perceptualHash, row.perceptual_hash) <= 4) {
        return { isDuplicate: true, reason: 'perceptual_hash', existingId: row.id, normalizedUrl, captionHash };
      }
    }
  }

  // 7. Near-duplicate caption similarity check against latest 250 videos
  if (normalizeCaptionText(combinedText).length >= 24) {
    const recent = await db.all(
      `SELECT id, title, description FROM discovered_videos ORDER BY discovered_at DESC LIMIT 250`,
    );
    for (const row of recent) {
      const sim = captionSimilarity(combinedText, `${row.title || ''} ${row.description || ''}`);
      if (sim >= 0.85) {
        return {
          isDuplicate: true,
          reason: `near_duplicate_caption (${Math.round(sim * 100)}%)`,
          existingId: row.id,
          normalizedUrl,
          captionHash,
        };
      }
    }
  }

  return { isDuplicate: false, reason: null, existingId: null, normalizedUrl, captionHash };
}
