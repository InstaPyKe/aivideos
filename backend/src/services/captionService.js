import { randomId } from '../utils/crypto.js';
import { safeJsonParse } from '../utils/http.js';
import { generateAiCaption, transcribeDownloadedMedia } from './aiService.js';

/**
 * Retrieves all caption records for a video, strictly preserving source attribution:
 * - 'original': Original platform caption / description
 * - 'transcript': Extracted authorized subtitle or speech-to-text transcript
 * - 'ai_generated': AI-generated or AI-transformed caption
 */
export async function getVideoCaptions(db, videoId) {
  const rows = await db.all(
    `SELECT id, video_id, source_type, variant, content, hashtags_json, model_used, language, created_at
     FROM video_captions
     WHERE video_id = ?
     ORDER BY created_at DESC`,
    [videoId],
  );

  return rows.map((r) => ({
    id: r.id,
    videoId: r.video_id,
    sourceType: r.source_type,
    sourceLabel: formatSourceLabel(r.source_type),
    variant: r.variant,
    content: r.content,
    hashtags: safeJsonParse(r.hashtags_json, []),
    modelUsed: r.model_used,
    language: r.language,
    createdAt: r.created_at,
  }));
}

export function formatSourceLabel(sourceType) {
  switch (sourceType) {
    case 'original':
      return 'Exact original caption';
    case 'transcript':
      return 'Extracted transcript';
    case 'ai_generated':
      return 'AI-generated caption';
    default:
      return 'Caption';
  }
}

export function extractHashtagsFromText(text = '') {
  const matches = String(text).match(/#[a-zA-Z0-9_]+/g) || [];
  return Array.from(new Set(matches)).slice(0, 12);
}

export async function saveVideoCaption(db, { videoId, sourceType, variant = 'default', content, hashtags = [], modelUsed = null, language = 'unknown', userId = null }) {
  const id = randomId('cap');
  await db.run(
    `INSERT INTO video_captions (id, video_id, source_type, variant, content, hashtags_json, model_used, language, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, videoId, sourceType, variant, content, JSON.stringify(hashtags), modelUsed, language, userId],
  );
  return {
    id,
    videoId,
    sourceType,
    sourceLabel: formatSourceLabel(sourceType),
    variant,
    content,
    hashtags,
    modelUsed,
    language,
    createdAt: new Date().toISOString(),
  };
}

export async function generateAndStoreAiCaption(db, config, { video, action = 'generate', currentText = '', userId = null, fetchImpl }) {
  const result = await generateAiCaption(db, config, video, { action, currentText, fetchImpl });
  if (!result.ok) return result;

  const saved = await saveVideoCaption(db, {
    videoId: video.id,
    sourceType: 'ai_generated',
    variant: result.variant,
    content: result.caption,
    hashtags: result.hashtags,
    modelUsed: result.modelUsed,
    language: video.language || 'unknown',
    userId,
  });

  return { ok: true, caption: saved };
}

export async function transcribePermittedVideo(db, config, { video, downloadRow, userId = null, fetchImpl }) {
  if (video.download_eligibility !== 'permitted') {
    return {
      ok: false,
      code: 'PERMISSION_REQUIRED',
      error: 'Speech-to-text transcription is only permitted for videos you have authorization to download and process.',
    };
  }
  if (!downloadRow || downloadRow.status !== 'completed' || !downloadRow.file_path) {
    return {
      ok: false,
      code: 'DOWNLOAD_REQUIRED',
      error: 'Download the authorized video first before running speech-to-text transcription.',
    };
  }

  const fs = await import('node:fs/promises');
  let buffer;
  try {
    buffer = await fs.readFile(downloadRow.file_path);
  } catch {
    return {
      ok: false,
      code: 'FILE_UNAVAILABLE',
      error: 'Downloaded media file is no longer available on disk (it may have expired).',
    };
  }

  // Whisper API has a 25MB limit
  if (buffer.byteLength > 25 * 1024 * 1024) {
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      error: 'Downloaded media exceeds the 25MB Whisper API limit for direct transcription.',
    };
  }

  const res = await transcribeDownloadedMedia(db, config, {
    fileBuffer: buffer,
    fileName: downloadRow.file_name || 'video.mp4',
    mimeType: downloadRow.mime_type || 'video/mp4',
    fetchImpl,
  });

  if (!res.ok) return res;

  const saved = await saveVideoCaption(db, {
    videoId: video.id,
    sourceType: 'transcript',
    variant: 'whisper',
    content: res.transcript,
    hashtags: [],
    modelUsed: res.modelUsed,
    language: video.language || 'unknown',
    userId,
  });

  return { ok: true, caption: saved };
}
