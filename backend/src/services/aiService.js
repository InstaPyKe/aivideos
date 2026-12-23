import { getPlatformCredentials } from './authService.js';
import { clampNumber, safeJsonParse } from '../utils/http.js';
import { randomId } from '../utils/crypto.js';

const CATEGORY_HINTS = {
  entertainment: ['movie', 'film', 'music', 'concert', 'netflix', 'show', 'trailer', 'pop', 'viral'],
  sports: ['goal', 'football', 'soccer', 'nba', 'basketball', 'ufc', 'boxing', 'tennis', 'cricket', 'match', 'highlights', 'athlete'],
  'celebrity-news': ['celebrity', 'red carpet', 'hollywood', 'gossip', 'paparazzi', 'star', 'award'],
  interviews: ['interview', 'podcast', 'q&a', 'talks', 'host', 'guest', 'conversation', 'press'],
  comedy: ['funny', 'comedy', 'standup', 'stand-up', 'prank', 'sketch', 'hilarious', 'joke', 'laugh'],
  technology: ['ai', 'tech', 'software', 'iphone', 'android', 'startup', 'coding', 'robot', 'gadget', 'science', 'gpu', 'app'],
  education: ['how to', 'tutorial', 'explained', 'learn', 'history', 'science', 'fact', 'lesson', 'guide'],
  lifestyle: ['travel', 'food', 'recipe', 'fitness', 'workout', 'fashion', 'home', 'routine', 'wellness'],
  motivation: ['motivation', 'mindset', 'discipline', 'success', 'inspire', 'habits', 'grind', 'advice'],
  'trending-discussions': ['debate', 'opinion', 'trending', 'breaking', 'discussion', 'reaction', 'news'],
};

const SENSITIVE_TERMS = [
  'gore', 'graphic violence', 'explicit nudity', 'suicide', 'self-harm', 'terrorism', 'nsfw',
];

/**
 * Resolves effective AI provider configuration from system_settings + encrypted DB credentials + env vars.
 */
export async function resolveAiConfig(db, config) {
  const row = await db.get(`SELECT value_json FROM system_settings WHERE key = 'ai_config'`);
  const setting = safeJsonParse(row?.value_json, {}) || {};
  const creds = await getPlatformCredentials(db, config, 'ai');

  const openaiApiKey = creds.openai_api_key || config.ai.openaiApiKey || '';
  const geminiApiKey = creds.gemini_api_key || config.ai.geminiApiKey || '';

  let provider = (setting.provider || config.ai.provider || 'none').toLowerCase();
  if (provider === 'none') {
    if (openaiApiKey) provider = 'openai';
    else if (geminiApiKey) provider = 'gemini';
  }

  const configured =
    (provider === 'openai' || provider === 'openai_compatible')
      ? Boolean(openaiApiKey)
      : provider === 'gemini'
        ? Boolean(geminiApiKey)
        : false;

  return {
    provider,
    configured,
    model:
      setting.model ||
      (provider === 'gemini' ? config.ai.geminiModel : config.ai.openaiModel),
    baseUrl: (setting.baseUrl || config.ai.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    openaiApiKey,
    geminiApiKey,
    enableAutoSummary: setting.enableAutoSummary !== false,
    enableSensitiveFlagging: setting.enableSensitiveFlagging !== false,
  };
}

/**
 * Executes a real LLM completion against OpenAI / OpenAI-compatible / Gemini REST APIs.
 * Never returns fake AI responses when credentials are missing or the provider fails.
 */
async function callLlm(db, aiCfg, { systemPrompt, userPrompt, jsonMode = false, temperature = 0.4, fetchImpl = globalThis.fetch }) {
  if (!aiCfg.configured) {
    return {
      ok: false,
      code: 'AI_UNCONFIGURED',
      error: 'No AI provider API key is configured. Set OPENAI_API_KEY or GEMINI_API_KEY in .env or Admin -> AI Settings.',
    };
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);

  try {
    let text = '';
    let statusCode = 200;

    if (aiCfg.provider === 'gemini') {
      const candidateModels = Array.from(new Set([aiCfg.model || 'gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.0-flash']));
      let lastErr = null;
      let modelUsed = aiCfg.model || 'gemini-2.5-flash';

      for (const m of candidateModels) {
        modelUsed = m;
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(aiCfg.geminiApiKey)}`;
        const body = {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature,
            ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
          },
        };
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        statusCode = res.status;
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim() || '';
          lastErr = null;
          break;
        }
        const msg = data?.error?.message || `Gemini API returned HTTP ${res.status}`;
        lastErr = msg;
        if (res.status === 404 || /not found|not supported|no longer available/i.test(msg)) {
          continue;
        }
        await recordAiUsage(db, 'gemini', statusCode, Date.now() - started, false, msg);
        return { ok: false, code: 'AI_PROVIDER_ERROR', error: msg };
      }

      if (lastErr) {
        await recordAiUsage(db, 'gemini', statusCode, Date.now() - started, false, lastErr);
        return { ok: false, code: 'AI_PROVIDER_ERROR', error: lastErr };
      }
      await recordAiUsage(db, 'gemini', statusCode, Date.now() - started, Boolean(text), text ? null : 'Empty response');
      if (!text) return { ok: false, code: 'AI_EMPTY_RESPONSE', error: 'AI provider returned an empty response.' };
      return { ok: true, text, model: `gemini:${modelUsed}` };
    } else {
      const url = `${aiCfg.baseUrl}/chat/completions`;
      const body = {
        model: aiCfg.model,
        temperature,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      };
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aiCfg.openaiApiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      statusCode = res.status;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || `AI API returned HTTP ${res.status}`;
        await recordAiUsage(db, aiCfg.provider, statusCode, Date.now() - started, false, msg);
        return { ok: false, code: 'AI_PROVIDER_ERROR', error: msg };
      }
      text = data?.choices?.[0]?.message?.content?.trim() || '';
    }

    await recordAiUsage(db, aiCfg.provider, statusCode, Date.now() - started, true, null);
    if (!text) {
      return { ok: false, code: 'AI_EMPTY_RESPONSE', error: 'AI provider returned an empty response.' };
    }
    return { ok: true, text, model: `${aiCfg.provider}:${aiCfg.model}` };
  } catch (err) {
    const msg = err?.name === 'AbortError' ? 'AI request timed out' : (err?.message || 'AI network error');
    await recordAiUsage(db, aiCfg.provider, null, Date.now() - started, false, msg);
    return { ok: false, code: 'AI_UNAVAILABLE', error: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function recordAiUsage(db, provider, statusCode, latencyMs, success, errorMessage) {
  if (!db) return;
  try {
    await db.run(
      `INSERT INTO api_usage_logs (id, platform_slug, endpoint, status_code, quota_cost, latency_ms, success, error_message)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      [randomId('api'), `ai:${provider}`, 'llm.complete', statusCode, latencyMs, success ? 1 : 0, errorMessage],
    );
  } catch {
    // Non-fatal telemetry failure
  }
}

/**
 * Analyzes a discovered video's title & description.
 * Uses the configured real AI provider when available, or falls back transparently
 * to deterministic heuristic analysis (clearly flagged as `mode: 'heuristic'`).
 */
export async function analyzeVideoContent(db, config, video, { categories = [], targetKeywords = [], fetchImpl = globalThis.fetch } = {}) {
  const aiCfg = await resolveAiConfig(db, config);
  const categorySlugs = categories.length
    ? categories.map((c) => c.slug)
    : Object.keys(CATEGORY_HINTS);

  if (aiCfg.configured) {
    const systemPrompt = [
      'You are a video content analyst for a repost preparation assistant.',
      'Analyze the provided video title and description strictly based on the text given. Do not invent metrics or facts.',
      `Return valid JSON with keys: subject (string, <=80 chars), categorySlug (one of: ${categorySlugs.join(', ')}), language (ISO-639-1 2-letter code or "unknown"), summary (string, 1-2 concise sentences), relevanceScore (integer 0-100), isSensitive (boolean), sensitiveReason (string or null).`,
    ].join(' ');

    const userPrompt = JSON.stringify({
      platform: video.platformSlug,
      title: video.title,
      description: (video.description || '').slice(0, 1200),
      creator: video.creatorName,
      targetKeywords: targetKeywords.slice(0, 10),
    });

    const llmRes = await callLlm(db, aiCfg, {
      systemPrompt,
      userPrompt,
      jsonMode: true,
      temperature: 0.2,
      fetchImpl,
    });

    if (llmRes.ok) {
      const parsed = safeJsonParse(llmRes.text, null);
      if (parsed && typeof parsed === 'object') {
        const cat = categorySlugs.includes(parsed.categorySlug)
          ? parsed.categorySlug
          : inferCategoryHeuristic(video, categorySlugs);
        return {
          mode: 'ai',
          modelUsed: llmRes.model,
          subject: String(parsed.subject || video.title || '').slice(0, 120),
          categorySlug: cat,
          language: String(parsed.language || video.language || 'unknown').slice(0, 16),
          summary: String(parsed.summary || '').slice(0, 400),
          relevanceScore: clampNumber(parsed.relevanceScore, 0, 100, 60),
          isSensitive: Boolean(parsed.isSensitive),
          sensitiveReason: parsed.isSensitive ? String(parsed.sensitiveReason || 'Flagged by AI content review') : null,
        };
      }
    }
  }

  // Deterministic transparent heuristic fallback (never labeled as AI)
  return analyzeVideoHeuristic(video, categorySlugs, targetKeywords);
}

export function analyzeVideoHeuristic(video, categorySlugs, targetKeywords = []) {
  const haystack = `${video.title || ''} ${video.description || ''}`.toLowerCase();
  const categorySlug = inferCategoryHeuristic(video, categorySlugs);

  // Keyword match score
  let kwHits = 0;
  for (const kw of targetKeywords) {
    const terms = String(kw || '').toLowerCase().split(/\s+/).filter((t) => t.length > 2);
    if (terms.some((t) => haystack.includes(t))) kwHits += 1;
  }

  const baseScore = 45;
  const kwBonus = Math.min(35, kwHits * 15);
  const metadataBonus = (video.description && video.description.length > 30 ? 10 : 0) + (video.thumbnailUrl ? 5 : 0);
  const relevanceScore = clampNumber(baseScore + kwBonus + metadataBonus, 10, 95, 50);

  const matchedSensitive = SENSITIVE_TERMS.find((t) => haystack.includes(t));
  const summarySource = (video.description || video.title || '').replace(/\s+/g, ' ').trim();
  const summary = summarySource.length > 180 ? `${summarySource.slice(0, 177)}...` : summarySource;

  return {
    mode: 'heuristic',
    modelUsed: null,
    subject: (video.title || 'Untitled Video').slice(0, 100),
    categorySlug,
    language: video.language || 'unknown',
    summary,
    relevanceScore,
    isSensitive: Boolean(matchedSensitive),
    sensitiveReason: matchedSensitive ? `Matched sensitive keyword: "${matchedSensitive}"` : null,
  };
}

function inferCategoryHeuristic(video, allowedSlugs) {
  const text = `${video.title || ''} ${video.description || ''}`.toLowerCase();
  let bestSlug = allowedSlugs.includes('trending-discussions') ? 'trending-discussions' : (allowedSlugs[0] || 'entertainment');
  let bestCount = 0;

  for (const [slug, words] of Object.entries(CATEGORY_HINTS)) {
    if (!allowedSlugs.includes(slug)) continue;
    let count = 0;
    for (const w of words) {
      if (text.includes(w)) count += 1;
    }
    if (count > bestCount) {
      bestCount = count;
      bestSlug = slug;
    }
  }
  return bestSlug;
}

/**
 * Computes recency score (0-100) based on publication date.
 */
export function computeRecencyScore(publishedAt) {
  if (!publishedAt) return 50;
  const ts = new Date(publishedAt).getTime();
  if (!Number.isFinite(ts)) return 50;
  const ageHours = Math.max(0, (Date.now() - ts) / 3600000);
  if (ageHours <= 6) return 100;
  if (ageHours <= 24) return 90;
  if (ageHours <= 72) return 75;
  if (ageHours <= 168) return 60;
  if (ageHours <= 720) return 40;
  return 20;
}

/**
 * Generates or transforms captions via the configured real AI provider.
 * Strictly preserves creator credit and never fabricates AI output when unconfigured.
 */
export async function generateAiCaption(db, config, video, { action = 'generate', currentText = '', fetchImpl = globalThis.fetch } = {}) {
  const aiCfg = await resolveAiConfig(db, config);
  if (!aiCfg.configured) {
    return {
      ok: false,
      code: 'AI_UNCONFIGURED',
      error: 'AI caption generation requires an AI provider API key. Configure OPENAI_API_KEY or GEMINI_API_KEY in Admin -> AI Settings or .env.',
    };
  }

  const instructions = {
    generate: 'Write a fresh, engaging social repost caption (2-3 sentences) based on the video metadata, include credit to the original creator, and provide 5 relevant hashtags.',
    regenerate: 'Write a noticeably different alternative repost caption with a fresh hook, credit to the original creator, and 5 relevant hashtags.',
    shorten: 'Rewrite the provided caption into a punchy, concise 1-sentence version under 140 characters while keeping creator attribution, plus 3-5 hashtags.',
    engaging: 'Rewrite the provided caption to be more engaging and conversation-starting with a strong hook and question for viewers, keeping creator credit, plus 5 hashtags.',
    hashtags: 'Keep the caption concise and generate 8 highly relevant, non-spammy hashtags tailored to this video.',
  };

  const systemPrompt = [
    'You are a social media caption assistant.',
    'Always preserve original creator attribution and never claim this AI-generated caption is the original creator text.',
    'Return strict JSON with keys: caption (string, without trailing hashtags block) and hashtags (array of strings each starting with #).',
  ].join(' ');

  const userPrompt = JSON.stringify({
    task: instructions[action] || instructions.generate,
    source: video.source_name || video.sourceName || video.source_type || 'Direct Video',
    title: video.title,
    description: (video.description || '').slice(0, 1000),
    creatorName: video.creator_name || video.creatorName,
    currentCaption: currentText.slice(0, 1000),
  });

  const res = await callLlm(db, aiCfg, {
    systemPrompt,
    userPrompt,
    jsonMode: true,
    temperature: action === 'regenerate' ? 0.85 : 0.55,
    fetchImpl,
  });

  if (!res.ok) return res;

  const parsed = safeJsonParse(res.text, null);
  const caption = parsed?.caption ? String(parsed.caption).trim() : res.text.trim();
  const rawTags = Array.isArray(parsed?.hashtags) ? parsed.hashtags : [];
  const hashtags = rawTags
    .map((t) => String(t).trim())
    .filter(Boolean)
    .map((t) => (t.startsWith('#') ? t : `#${t.replace(/\s+/g, '')}`))
    .slice(0, 10);

  return {
    ok: true,
    caption,
    hashtags,
    modelUsed: res.model,
    variant: action === 'generate' || action === 'regenerate' ? 'default' : action,
  };
}

/**
 * Speech-to-text transcription using OpenAI Whisper API for permitted downloaded media ONLY.
 */
export async function transcribeDownloadedMedia(db, config, { fileBuffer, fileName, mimeType, fetchImpl = globalThis.fetch }) {
  const aiCfg = await resolveAiConfig(db, config);
  if (!aiCfg.openaiApiKey) {
    return {
      ok: false,
      code: 'TRANSCRIPTION_UNCONFIGURED',
      error: 'Speech-to-text transcription requires OPENAI_API_KEY configured for Whisper API.',
    };
  }

  const form = new FormData();
  const blob = new Blob([fileBuffer], { type: mimeType || 'video/mp4' });
  form.append('file', blob, fileName || 'video.mp4');
  form.append('model', 'whisper-1');

  const started = Date.now();
  try {
    const res = await fetchImpl(`${aiCfg.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiCfg.openaiApiKey}` },
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    const latency = Date.now() - started;

    if (!res.ok) {
      const msg = data?.error?.message || `Transcription API returned HTTP ${res.status}`;
      await recordAiUsage(db, 'whisper', res.status, latency, false, msg);
      return { ok: false, code: 'TRANSCRIPTION_FAILED', error: msg };
    }

    await recordAiUsage(db, 'whisper', res.status, latency, true, null);
    return {
      ok: true,
      transcript: String(data?.text || '').trim(),
      modelUsed: 'openai:whisper-1',
    };
  } catch (err) {
    return { ok: false, code: 'TRANSCRIPTION_FAILED', error: err?.message || 'Transcription network failure' };
  }
}

/**
 * Uses configured Gemini / OpenAI key to plan 4-6 crisp youth (15-35) #funny comedy search queries.
 */
export async function planDiscoveryQueriesWithAi(db, config, { userInput = '', linkTitle = null, discoverMore = false, avoidTitles = [], fetchImpl = globalThis.fetch } = {}) {
  const aiCfg = await resolveAiConfig(db, config);
  if (!aiCfg.configured) return { usedAi: false, themeSummary: null, queries: [] };

  const systemPrompt = [
    'You are the Gemini AI Discovery Curator for ClipFlow AI (vertical 10s-40s comedy shorts for ages 15-35).',
    'Generate 5 crisp 1-3 word search queries for Internet Archive / Wikimedia Commons targeting relatable super-social #funny clips (friends, roommates, college, dating, gym, prank, reaction).',
    'Return strict JSON: {"themeSummary": string, "queries": [string, string, string, string, string]}.',
  ].join(' ');

  const userPrompt = JSON.stringify({
    userInput: String(userInput || '').trim(),
    linkTitle,
    discoverMore: Boolean(discoverMore),
    avoidTitles: avoidTitles.slice(0, 10),
  });

  const res = await callLlm(db, aiCfg, {
    systemPrompt,
    userPrompt,
    jsonMode: true,
    temperature: discoverMore ? 0.8 : 0.5,
    fetchImpl,
  });
  if (!res.ok) return { usedAi: false, themeSummary: null, queries: [] };

  const parsed = safeJsonParse(res.text, null);
  const rawQueries = Array.isArray(parsed?.queries) ? parsed.queries : [];
  const queries = rawQueries.map((q) => String(q).trim()).filter((q) => q.length >= 2).slice(0, 5);
  return {
    usedAi: queries.length > 0,
    themeSummary: parsed?.themeSummary ? String(parsed.themeSummary).trim() : null,
    queries,
  };
}
