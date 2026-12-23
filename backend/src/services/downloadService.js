import { randomId } from '../utils/crypto.js';
import { validateExternalMediaUrl } from '../utils/ssrf.js';
import { computeMediaPerceptualHash, hammingDistanceHex, normalizeSourceUrl } from './duplicateService.js';

const ALLOWED_VIDEO_MIMES = new Map([
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/ogg', '.ogv'],
  ['video/x-matroska', '.mkv'],
  ['video/mpeg', '.mpg'],
]);

// Tracks active AbortControllers and in-flight enqueue locks to prevent double-click races
const activeAbortControllers = new Map();
const enqueueLocks = new Set();

/**
 * Checks first bytes for known video container magic headers when Content-Type is generic.
 */
function detectVideoFromMagicBytes(bytes) {
  if (!bytes || bytes.length < 12) return null;
  // MP4 / QuickTime: ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { mime: 'video/mp4', ext: '.mp4' };
  }
  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { mime: 'video/webm', ext: '.webm' };
  }
  // Ogg: OggS
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return { mime: 'video/ogg', ext: '.ogv' };
  }
  return null;
}

/**
 * Queues a download job ONLY if the video is explicitly permitted for download.
 * Never attempts unauthorized downloads or scraping.
 */
export async function requestVideoDownload(db, config, { videoId, userId, allowLocalhostForTests = false }) {
  const video = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [videoId]);
  if (!video) {
    return { ok: false, status: 404, code: 'VIDEO_NOT_FOUND', error: 'Video not found.' };
  }

  if (video.download_eligibility !== 'permitted') {
    const messages = {
      requires_authorization: video.download_eligibility_reason || 'Downloading this video requires explicit rights-holder authorization.',
      preview_only: video.download_eligibility_reason || 'This video is preview-only under platform terms and cannot be downloaded.',
      unavailable: video.download_eligibility_reason || 'This video is unavailable for download.',
    };
    return {
      ok: false,
      status: 403,
      code: 'DOWNLOAD_NOT_PERMITTED',
      eligibility: video.download_eligibility,
      error: messages[video.download_eligibility] || 'Video is not eligible for download.',
    };
  }

  if (!video.authorized_media_url) {
    return {
      ok: false,
      status: 422,
      code: 'MISSING_MEDIA_URL',
      error: 'No authorized direct media URL is available for this video.',
    };
  }

  const urlCheck = await validateExternalMediaUrl(video.authorized_media_url, { allowLocalhostForTests });
  if (!urlCheck.valid) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MEDIA_URL',
      error: `Media URL blocked: ${urlCheck.reason}`,
    };
  }

  const normMediaUrl = normalizeSourceUrl(urlCheck.url);
  const lockKey = `${videoId}|${normMediaUrl}`;
  if (enqueueLocks.has(lockKey)) {
    const inflight = await db.get(
      `SELECT * FROM video_downloads WHERE video_id = ? AND status IN ('queued', 'downloading', 'completed') ORDER BY created_at DESC LIMIT 1`,
      [videoId],
    );
    if (inflight) {
      return { ok: true, status: 200, reused: true, duplicatePrevented: true, download: formatDownloadRow(inflight) };
    }
  }

  enqueueLocks.add(lockKey);
  try {
    // Strictly prevent duplicate downloads by checking BOTH video_id AND media_url (exact or normalized)
    const candidates = await db.all(
      `SELECT * FROM video_downloads
       WHERE status IN ('queued', 'downloading', 'completed')
       ORDER BY created_at DESC LIMIT 300`,
    );

    const fs = await import('node:fs');
    for (const existing of candidates) {
      const sameVideo = existing.video_id === videoId;
      const sameUrl = existing.media_url === urlCheck.url || normalizeSourceUrl(existing.media_url) === normMediaUrl;
      if (!sameVideo && !sameUrl) continue;

      if (existing.status === 'queued' || existing.status === 'downloading') {
        return { ok: true, status: 200, reused: true, duplicatePrevented: true, download: formatDownloadRow(existing) };
      }
      if (existing.status === 'completed' && existing.file_path) {
        const notExpired = !existing.expires_at || new Date(existing.expires_at).getTime() > Date.now();
        if (notExpired && fs.existsSync(existing.file_path)) {
          return { ok: true, status: 200, reused: true, duplicatePrevented: true, download: formatDownloadRow(existing) };
        }
      }
    }

    const downloadId = randomId('dl');
    const expiresAt = config.downloadExpiryHours > 0
      ? new Date(Date.now() + config.downloadExpiryHours * 3600 * 1000).toISOString()
      : null;

    await db.run(
      `INSERT INTO video_downloads (id, video_id, user_id, status, media_url, progress_pct, expires_at)
       VALUES (?, ?, ?, 'queued', ?, 0, ?)`,
      [downloadId, videoId, userId || null, urlCheck.url, expiresAt],
    );

    const row = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
    return { ok: true, status: 202, reused: false, duplicatePrevented: false, download: formatDownloadRow(row) };
  } finally {
    enqueueLocks.delete(lockKey);
  }
}

export async function cancelVideoDownload(db, downloadId) {
  const row = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
  if (!row) return { ok: false, status: 404, error: 'Download job not found.' };

  if (row.status === 'completed') {
    return { ok: false, status: 409, error: 'Download is already completed.' };
  }

  const controller = activeAbortControllers.get(downloadId);
  if (controller) {
    controller.abort();
    activeAbortControllers.delete(downloadId);
  }

  await db.run(
    `UPDATE video_downloads
     SET status = 'cancelled', error_message = 'Cancelled by user', updated_at = datetime('now')
     WHERE id = ?`,
    [downloadId],
  );

  const updated = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
  return { ok: true, status: 200, download: formatDownloadRow(updated) };
}

/**
 * Executes a single queued download job on the Node.js background worker.
 * Streams chunks to disk, validates content type and size, tracks progress,
 * handles expired URLs and cancellations, and computes SHA-256 + perceptual hash.
 */
export async function processDownloadJob(db, config, downloadId, options = {}) {
  const { allowLocalhostForTests = false, fetchImpl = globalThis.fetch } = options;
  const [fs, path, cryptoMod] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:crypto'),
  ]);

  const row = await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
  if (!row || row.status !== 'queued') return null;

  const urlCheck = await validateExternalMediaUrl(row.media_url, { allowLocalhostForTests });
  if (!urlCheck.valid) {
    await markDownloadFailed(db, downloadId, `Blocked media URL: ${urlCheck.reason}`);
    return null;
  }

  const maxBytes = config.maxDownloadSizeMb * 1024 * 1024;
  fs.mkdirSync(config.downloadStorageDir, { recursive: true });

  const controller = new AbortController();
  activeAbortControllers.set(downloadId, controller);

  await db.run(
    `UPDATE video_downloads SET status = 'downloading', started_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    [downloadId],
  );

  let tempPath = path.join(config.downloadStorageDir, `${downloadId}.part`);
  let writeStream = null;

  try {
    const response = await fetchImpl(urlCheck.url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });

    if (response.status === 403 || response.status === 410) {
      await markDownloadFailed(db, downloadId, `Media URL expired or unauthorized (HTTP ${response.status}). Refresh the source metadata and retry.`);
      return null;
    }
    if (response.status === 404) {
      await markDownloadFailed(db, downloadId, 'Media file is no longer available at the source (HTTP 404).');
      await db.run(`UPDATE discovered_videos SET status = 'unavailable', download_eligibility = 'unavailable', updated_at = datetime('now') WHERE id = ?`, [row.video_id]);
      return null;
    }
    if (!response.ok || !response.body) {
      await markDownloadFailed(db, downloadId, `Upstream media server returned HTTP ${response.status}.`);
      return null;
    }

    // Re-check final redirected URL against SSRF rules
    if (response.url && response.url !== urlCheck.url) {
      const redirCheck = await validateExternalMediaUrl(response.url, { allowLocalhostForTests });
      if (!redirCheck.valid) {
        await markDownloadFailed(db, downloadId, `Redirect target blocked: ${redirCheck.reason}`);
        return null;
      }
    }

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      await markDownloadFailed(db, downloadId, `File size (${Math.round(contentLength / 1048576)}MB) exceeds maximum allowed limit of ${config.maxDownloadSizeMb}MB.`);
      return null;
    }

    const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    let detectedMime = ALLOWED_VIDEO_MIMES.has(rawMime) ? rawMime : null;
    let detectedExt = detectedMime ? ALLOWED_VIDEO_MIMES.get(detectedMime) : null;

    writeStream = fs.createWriteStream(tempPath, { highWaterMark: 1024 * 1024 });
    let streamError = null;
    const onStreamError = (err) => { streamError = err; };
    writeStream.on('error', onStreamError);

    const hasher = cryptoMod.createHash('sha256');
    const reader = response.body.getReader();

    let bytesDownloaded = 0;
    let lastProgressUpdate = 0;
    let lastCancelCheck = 0;
    let firstChunkChecked = false;
    const sampleChunks = [];
    let sampleLen = 0;

    while (true) {
      if (streamError) throw streamError;
      if (controller.signal.aborted) throw new Error('CANCELLED_BY_USER');

      const now = Date.now();
      // Check DB cancel state at most once per second instead of every TCP chunk
      if (now - lastCancelCheck >= 1000) {
        lastCancelCheck = now;
        const statusCheck = await db.get('SELECT status FROM video_downloads WHERE id = ?', [downloadId]);
        if (!statusCheck || statusCheck.status === 'cancelled') {
          controller.abort();
          throw new Error('CANCELLED_BY_USER');
        }
      }

      const { done, value } = await reader.read();
      if (done) break;

      if (!firstChunkChecked) {
        firstChunkChecked = true;
        if (!detectedMime) {
          const magic = detectVideoFromMagicBytes(value);
          if (!magic) {
            throw new Error(`Unsupported or unsafe media content type (${rawMime || 'unknown'}). Only verified video files are permitted.`);
          }
          detectedMime = magic.mime;
          detectedExt = magic.ext;
        }
      }

      bytesDownloaded += value.byteLength;
      if (bytesDownloaded > maxBytes) {
        throw new Error(`Download aborted: stream exceeded maximum allowed size of ${config.maxDownloadSizeMb}MB.`);
      }

      hasher.update(value);
      if (sampleLen < 512 * 1024) {
        sampleChunks.push(value);
        sampleLen += value.byteLength;
      }

      if (!writeStream.write(value)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            writeStream.off('error', onWaitErr);
            resolve();
          };
          const onWaitErr = (err) => {
            writeStream.off('drain', onDrain);
            reject(err);
          };
          writeStream.once('drain', onDrain);
          writeStream.once('error', onWaitErr);
        });
      }

      if (now - lastProgressUpdate >= 600) {
        lastProgressUpdate = now;
        const pct = contentLength > 0 ? Math.min(99, Math.round((bytesDownloaded / contentLength) * 100)) : 50;
        await db.run(
          `UPDATE video_downloads
           SET bytes_downloaded = ?, file_size_bytes = ?, progress_pct = ?, mime_type = ?, updated_at = datetime('now')
           WHERE id = ?`,
          [bytesDownloaded, contentLength || bytesDownloaded, pct, detectedMime, downloadId],
        );
      }
    }

    if (streamError) throw streamError;
    await new Promise((resolve, reject) => {
      const onFinish = () => {
        writeStream.off('error', onEndErr);
        resolve();
      };
      const onEndErr = (err) => {
        writeStream.off('finish', onFinish);
        reject(err);
      };
      writeStream.once('finish', onFinish);
      writeStream.once('error', onEndErr);
      writeStream.end();
    });
    writeStream.off('error', onStreamError);
    writeStream = null;

    if (bytesDownloaded === 0) {
      throw new Error('Downloaded file was empty (0 bytes).');
    }

    const sha256Hash = hasher.digest('hex');
    const mergedSample = Buffer.concat(sampleChunks.map((c) => Buffer.from(c)));
    const perceptualHash = computeMediaPerceptualHash(mergedSample);

    // Cross-file deduplication on disk: never save a duplicate physical file if identical bytes/pHash already exist!
    let existingFileRow = await db.get(
      `SELECT id, file_path, file_name, mime_type, file_size_bytes
       FROM video_downloads
       WHERE status = 'completed' AND file_path IS NOT NULL AND id != ? AND sha256_hash = ?
       ORDER BY completed_at DESC LIMIT 1`,
      [downloadId, sha256Hash],
    );

    if (!existingFileRow && perceptualHash) {
      const recentCompleted = await db.all(
        `SELECT id, file_path, file_name, mime_type, file_size_bytes, perceptual_hash
         FROM video_downloads
         WHERE status = 'completed' AND file_path IS NOT NULL AND perceptual_hash IS NOT NULL AND id != ?
         ORDER BY completed_at DESC LIMIT 250`,
        [downloadId],
      );
      for (const prev of recentCompleted) {
        if (hammingDistanceHex(perceptualHash, prev.perceptual_hash) <= 4) {
          existingFileRow = prev;
          break;
        }
      }
    }

    let fileName;
    let finalPath;
    let deduplicated = false;

    if (existingFileRow && existingFileRow.file_path && fs.existsSync(existingFileRow.file_path)) {
      // Remove duplicate temporary .part file and reuse the already-saved local video file
      try { fs.unlinkSync(tempPath); } catch {}
      tempPath = null;
      finalPath = existingFileRow.file_path;
      fileName = existingFileRow.file_name;
      deduplicated = true;
    } else {
      const finalExt = detectedExt || '.mp4';
      fileName = `video_${row.video_id}_${downloadId}${finalExt}`;
      finalPath = path.join(config.downloadStorageDir, fileName);
      fs.renameSync(tempPath, finalPath);
      tempPath = null;
    }

    await db.run(
      `UPDATE video_downloads
       SET status = 'completed',
           file_path = ?,
           file_name = ?,
           mime_type = ?,
           file_size_bytes = ?,
           bytes_downloaded = ?,
           progress_pct = 100,
           sha256_hash = ?,
           perceptual_hash = ?,
           error_message = ?,
           completed_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`,
      [
        finalPath,
        fileName,
        detectedMime || existingFileRow?.mime_type || 'video/mp4',
        bytesDownloaded,
        bytesDownloaded,
        sha256Hash,
        perceptualHash,
        deduplicated ? 'Duplicate media bytes detected — reused existing local file (no duplicate written to disk).' : null,
        downloadId,
      ],
    );

    await db.run(
      `UPDATE discovered_videos
       SET status = CASE WHEN status != 'posted' THEN 'downloaded' ELSE status END,
           media_fingerprint = COALESCE(media_fingerprint, ?),
           perceptual_hash = COALESCE(perceptual_hash, ?),
           updated_at = datetime('now')
       WHERE id = ?`,
      [sha256Hash, perceptualHash, row.video_id],
    );

    await db.run(
      `INSERT INTO processing_history (id, video_id, user_id, action, details_json)
       VALUES (?, ?, ?, 'downloaded', ?)`,
      [randomId('hist'), row.video_id, row.user_id, JSON.stringify({ downloadId, fileName, bytesDownloaded, sha256Hash })],
    );

    return await db.get('SELECT * FROM video_downloads WHERE id = ?', [downloadId]);
  } catch (err) {
    if (writeStream) {
      try { writeStream.destroy(); } catch {}
    }
    if (tempPath) {
      try { fs.unlinkSync(tempPath); } catch {}
    }

    if (err?.message === 'CANCELLED_BY_USER' || err?.name === 'AbortError') {
      await db.run(
        `UPDATE video_downloads SET status = 'cancelled', error_message = 'Download cancelled', updated_at = datetime('now') WHERE id = ?`,
        [downloadId],
      );
      return null;
    }

    await markDownloadFailed(db, downloadId, err?.message || 'Download interrupted by network error.');
    return null;
  } finally {
    activeAbortControllers.delete(downloadId);
  }
}

async function markDownloadFailed(db, downloadId, message) {
  await db.run(
    `UPDATE video_downloads
     SET status = 'failed', error_message = ?, updated_at = datetime('now')
     WHERE id = ?`,
    [String(message).slice(0, 500), downloadId],
  );
}

/**
 * Recovers interrupted download jobs left in 'downloading' state after an unexpected crash/restart.
 */
export async function recoverInterruptedDownloads(db) {
  const stuck = await db.all(`SELECT id FROM video_downloads WHERE status = 'downloading'`);
  if (!stuck.length) return 0;
  await db.run(
    `UPDATE video_downloads
     SET status = 'queued',
         error_message = 'Recovered after worker restart; requeued automatically',
         bytes_downloaded = 0,
         progress_pct = 0,
         updated_at = datetime('now')
     WHERE status = 'downloading'`,
  );
  return stuck.length;
}

/**
 * Deletes expired downloaded temporary files from disk.
 */
export async function cleanupExpiredDownloads(db) {
  const fs = await import('node:fs');
  const expired = await db.all(
    `SELECT id, file_path FROM video_downloads
     WHERE status = 'completed' AND file_path IS NOT NULL AND expires_at IS NOT NULL AND expires_at < datetime('now')`,
  );
  let cleaned = 0;
  for (const row of expired) {
    try {
      if (row.file_path && fs.existsSync(row.file_path)) {
        fs.unlinkSync(row.file_path);
      }
      await db.run(`UPDATE video_downloads SET file_path = NULL, updated_at = datetime('now') WHERE id = ?`, [row.id]);
      cleaned += 1;
    } catch {
      // ignore cleanup error
    }
  }
  return cleaned;
}

export function formatDownloadRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    videoId: row.video_id,
    status: row.status,
    fileName: row.file_name || null,
    localPath: row.file_path || null,
    mimeType: row.mime_type || null,
    fileSizeBytes: Number(row.file_size_bytes || 0),
    bytesDownloaded: Number(row.bytes_downloaded || 0),
    progressPct: Number(row.progress_pct || 0),
    sha256Hash: row.sha256_hash || null,
    perceptualHash: row.perceptual_hash || null,
    errorMessage: row.error_message || null,
    downloadUrl: row.status === 'completed' && row.file_path ? `/api/downloads/${row.id}/file` : null,
    startedAt: row.started_at || null,
    completedAt: row.completed_at || null,
    expiresAt: row.expires_at || null,
    createdAt: row.created_at,
  };
}
