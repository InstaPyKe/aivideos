import { validateExternalMediaUrl } from '../utils/ssrf.js';
import { resolveAiConfig } from './aiService.js';
import { safeJsonParse } from '../utils/http.js';

const USER_AGENT = 'ClipFlowAI/1.0 (Local Open Video Discovery Assistant)';

// Promotional/app-store links often pasted alongside shared video links (e.g. TikTok Lite share text)
const IGNORED_PROMO_PATTERNS = [
  /tiktok\.com\/tiktoklite\/?$/i,
  /tiktok\.com\/download/i,
  /play\.google\.com/i,
  /apps\.apple\.com/i,
  /onelink\.me/i,
];

const BOILERPLATE_PHRASES = [
  /this post is shared via tiktok lite\.?/gi,
  /download tiktok lite to enjoy more posts:?/gi,
  /check out this video on tiktok\.?/gi,
  /shared via [a-z0-9\s]+\.?/gi,
  /watch more on [a-z0-9\s]+\.?/gi,
];

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'more', 'about',
  'what', 'when', 'where', 'which', 'their', 'there', 'here', 'just', 'like', 'into',
  'over', 'after', 'before', 'been', 'being', 'were', 'will', 'would', 'could', 'should',
  'video', 'videos', 'post', 'posts', 'clip', 'clips', 'watch', 'share', 'shared',
  'tiktok', 'lite', 'youtube', 'shorts', 'reels', 'instagram', 'facebook', 'twitter',
  'fyp', 'foryou', 'foryoupage', 'viral', 'trending', 'explore', 'follow', 'subscribe',
  'download', 'enjoy', 'official', 'original', 'sound', 'http', 'https', 'www', 'com',
]);

/**
 * Extracts the primary content URL and any user-written context text from
 * raw search input or pasted share messages (e.g. TikTok Lite share text).
 */
export function parseSearchInputForLink(rawInput = '') {
  const input = String(rawInput || '').trim();
  if (!input) return { hasLink: false, seedUrl: null, userNotes: '' };

  const urlMatches = input.match(/https?:\/\/[^\s<>()]+/gi) || [];
  const cleanedUrls = urlMatches.map((u) => u.replace(/[.,!?;:'")]+$/, ''));

  // Prefer the first URL that is NOT a promotional app-download link
  const seedUrl =
    cleanedUrls.find((u) => !IGNORED_PROMO_PATTERNS.some((re) => re.test(u))) ||
    cleanedUrls[0] ||
    null;

  let residual = input;
  for (const raw of urlMatches) {
    residual = residual.replace(raw, ' ');
  }
  for (const bp of BOILERPLATE_PHRASES) {
    residual = residual.replace(bp, ' ');
  }
  residual = residual.replace(/\s+/g, ' ').trim();

  return {
    hasLink: Boolean(seedUrl),
    seedUrl,
    userNotes: residual,
  };
}

function decodeHtmlEntities(str = '') {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function extractMetaContent(html, keys) {
  for (const key of keys) {
    const patterns = [
      new RegExp(`<meta\\b[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']+)["']`, 'i'),
      new RegExp(`<meta\\b[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${key}["']`, 'i'),
    ];
    for (const re of patterns) {
      const m = html.match(re);
      if (m && m[1]) return decodeHtmlEntities(m[1]).trim();
    }
  }
  return '';
}

async function readBoundedText(response, maxBytes = 65536) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // ignore partial read error
  } finally {
    try { await reader.cancel(); } catch {}
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * Resolves a pasted public share link (e.g. vm.tiktok.com, youtu.be, etc.) using
 * official public oEmbed APIs and standard OpenGraph meta tags only.
 * Never bypasses logins, CAPTCHAs, or platform download restrictions.
 */
export async function resolveLinkMetadata(rawUrl, { fetchImpl = globalThis.fetch, urlValidator = validateExternalMediaUrl } = {}) {
  const initialCheck = await urlValidator(rawUrl);
  if (!initialCheck.valid) {
    return { ok: false, error: `Link blocked: ${initialCheck.reason}` };
  }

  let canonicalUrl = initialCheck.url;
  let title = '';
  let description = '';
  let authorName = '';
  let thumbnailUrl = null;
  let platformHint = detectPlatformName(canonicalUrl);

  // Step 1: Follow short-link redirects safely (e.g. vm.tiktok.com -> www.tiktok.com/@user/video/...)
  const isShortLink = /(?:vm\.tiktok\.com|vt\.tiktok\.com|youtu\.be|t\.co|fb\.watch|bit\.ly|tinyurl\.com)/i.test(canonicalUrl);
  if (isShortLink) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetchImpl(canonicalUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,*/*;q=0.8' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.url && res.url !== canonicalUrl) {
        const finalCheck = await urlValidator(res.url);
        if (finalCheck.valid) {
          canonicalUrl = finalCheck.url;
          platformHint = detectPlatformName(canonicalUrl);
        }
      }

      // Opportunistically read bounded HTML meta tags from the resolved page
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('text/html')) {
        const html = await readBoundedText(res, 65536);
        title = extractMetaContent(html, ['og:title', 'twitter:title']);
        description = extractMetaContent(html, ['og:description', 'twitter:description', 'description']);
        thumbnailUrl = extractMetaContent(html, ['og:image', 'twitter:image']) || null;
        if (!title) {
          const tMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
          if (tMatch) title = decodeHtmlEntities(tMatch[1]).trim();
        }
      }
    } catch {
      // Proceed to oEmbed even if direct redirect fetch failed
    }
  }

  // Step 2: Query official public oEmbed endpoint when available (TikTok / YouTube / Vimeo)
  const oembedUrl = buildOfficialOembedUrl(canonicalUrl);
  if (oembedUrl) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const oRes = await fetchImpl(oembedUrl, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (oRes.ok) {
        const data = await oRes.json().catch(() => null);
        if (data && typeof data === 'object') {
          if (data.title) title = String(data.title).trim();
          if (data.author_name) authorName = String(data.author_name).trim();
          if (data.thumbnail_url) thumbnailUrl = String(data.thumbnail_url).trim();
        }
      }
    } catch {
      // Non-fatal; fallback to OpenGraph if already extracted
    }
  }

  // Step 3: If we still have no title (non-short-link without oEmbed), fetch bounded public HTML meta tags
  if (!title && !description && !isShortLink) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetchImpl(canonicalUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,*/*;q=0.8' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('text/html')) {
        const html = await readBoundedText(res, 65536);
        title = extractMetaContent(html, ['og:title', 'twitter:title']);
        description = extractMetaContent(html, ['og:description', 'twitter:description', 'description']);
        thumbnailUrl = extractMetaContent(html, ['og:image', 'twitter:image']) || null;
        if (!title) {
          const tMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
          if (tMatch) title = decodeHtmlEntities(tMatch[1]).trim();
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Filter out generic login/title walls so we never treat "TikTok - Make Your Day" as a real video subject
  const genericWallRe = /^(tiktok(\s*-\s*make your day)?|log in|login|sign in|instagram|facebook|x|just a moment|access denied)$/i;
  if (genericWallRe.test(title.trim())) title = '';
  if (genericWallRe.test(description.trim())) description = '';

  // Also inspect URL path slug as a final hint (e.g. /video-about-football-skills)
  const slugHint = extractSlugWords(canonicalUrl);

  return {
    ok: true,
    platform: platformHint,
    originalUrl: rawUrl,
    canonicalUrl,
    title,
    description,
    authorName,
    thumbnailUrl,
    slugHint,
  };
}

function detectPlatformName(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    if (h.includes('tiktok.com')) return 'TikTok';
    if (h.includes('youtube.com') || h.includes('youtu.be')) return 'YouTube';
    if (h.includes('instagram.com')) return 'Instagram';
    if (h.includes('facebook.com') || h.includes('fb.watch')) return 'Facebook';
    if (h.includes('x.com') || h.includes('twitter.com')) return 'X';
    if (h.includes('vimeo.com')) return 'Vimeo';
    return h.replace(/^www\./, '');
  } catch {
    return 'Web Link';
  }
}

function buildOfficialOembedUrl(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    if (h.includes('tiktok.com')) {
      return `https://www.tiktok.com/oembed?url=${encodeURIComponent(urlStr)}`;
    }
    if (h.includes('youtube.com') || h.includes('youtu.be')) {
      return `https://www.youtube.com/oembed?url=${encodeURIComponent(urlStr)}&format=json`;
    }
    if (h.includes('vimeo.com')) {
      return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(urlStr)}`;
    }
    return null;
  } catch {
    return null;
  }
}

function extractSlugWords(urlStr) {
  try {
    const u = new URL(urlStr);
    const segments = u.pathname
      .split('/')
      .filter((s) => s && !/^(@|video|watch|shorts|reel|reels|status|\d+|z[a-z0-9]{6,})$/i.test(s));
    const words = segments
      .join(' ')
      .replace(/[-_]+/g, ' ')
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w.toLowerCase()));
    return words.slice(0, 5).join(' ');
  } catch {
    return '';
  }
}

/**
 * Extracts targeted related search queries from resolved link metadata + user notes.
 * Uses configured OpenAI/Gemini AI if available, otherwise uses smart deterministic extraction.
 */
export async function deriveRelatedSearchQueries(db, config, { metadata, userNotes = '', fetchImpl = globalThis.fetch }) {
  const combinedSource = [metadata?.title, metadata?.description, userNotes, metadata?.slugHint]
    .filter(Boolean)
    .join(' ')
    .trim();

  // Extract explicit hashtags first (very high signal on TikTok/Reels/Shorts!)
  const rawHashtags = (combinedSource.match(/#[a-zA-Z0-9_]+/g) || [])
    .map((h) => h.slice(1).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim())
    .filter((h) => h.length >= 3 && !STOPWORDS.has(h.toLowerCase()));

  // Optional AI topic expansion when user configured OpenAI or Gemini
  const aiCfg = await resolveAiConfig(db, config);
  if (aiCfg.configured && combinedSource.length >= 4) {
    try {
      const prompt = JSON.stringify({
        task: 'Identify what this video is specifically about and return 3 concise, high-precision search queries (1-3 words each) to discover closely related open-licensed downloadable videos.',
        platform: metadata?.platform,
        title: metadata?.title,
        description: (metadata?.description || '').slice(0, 600),
        author: metadata?.authorName,
        userNotes,
      });
      const aiQueries = await askAiForRelatedQueries(aiCfg, prompt, fetchImpl);
      if (aiQueries.length > 0) {
        return {
          mode: 'ai',
          subject: aiQueries[0],
          queries: aiQueries.slice(0, 3),
        };
      }
    } catch {
      // Fall through cleanly to deterministic extraction
    }
  }

  // Deterministic smart extraction (zero AI key needed)
  const cleanTokens = combinedSource
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[@#][a-zA-Z0-9_]+/g, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w));

  // Frequency-rank tokens preserving order
  const counts = new Map();
  for (const t of cleanTokens) {
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  const rankedTokens = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([word]) => word);

  const queries = [];
  const seen = new Set();
  const pushQuery = (q) => {
    const clean = String(q || '').trim().toLowerCase();
    if (!clean || clean.length < 3 || seen.has(clean)) return;
    seen.add(clean);
    queries.push(clean);
  };

  if (rankedTokens.length >= 2) {
    pushQuery(`${rankedTokens[0]} ${rankedTokens[1]}`);
  }
  for (const tag of rawHashtags.slice(0, 2)) {
    pushQuery(tag);
  }
  for (const tok of rankedTokens.slice(0, 3)) {
    pushQuery(tok);
  }

  const subject = metadata?.title
    ? metadata.title.slice(0, 110)
    : (queries[0] || userNotes || 'related videos');

  return {
    mode: 'heuristic',
    subject,
    queries: queries.slice(0, 3),
  };
}

async function askAiForRelatedQueries(aiCfg, userPrompt, fetchImpl) {
  const systemPrompt = 'Return strict JSON: {"subject": string, "queries": [string, string, string]}. Queries must be concise 1-3 word topical search terms suitable for Wikimedia Commons and Internet Archive video search.';

  if (aiCfg.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(aiCfg.model)}:generateContent?key=${encodeURIComponent(aiCfg.geminiApiKey)}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
      }),
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    const txt = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
    const parsed = safeJsonParse(txt, null);
    return Array.isArray(parsed?.queries) ? parsed.queries.map((q) => String(q).trim()).filter(Boolean) : [];
  }

  const res = await fetchImpl(`${aiCfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aiCfg.openaiApiKey}` },
    body: JSON.stringify({
      model: aiCfg.model,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });
  if (!res.ok) return [];
  const data = await res.json().catch(() => ({}));
  const txt = data?.choices?.[0]?.message?.content || '';
  const parsed = safeJsonParse(txt, null);
  return Array.isArray(parsed?.queries) ? parsed.queries.map((q) => String(q).trim()).filter(Boolean) : [];
}
