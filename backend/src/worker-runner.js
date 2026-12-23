import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKEND_ROOT, getConfig, loadDotEnv } from './config.js';
import { openLocalDatabase } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import {
  cleanupExpiredDownloads,
  processDownloadJob,
  recoverInterruptedDownloads,
} from './services/downloadService.js';
import { runDiscoveryCycle } from './services/discoveryService.js';
import { safeJsonParse } from './utils/http.js';

const MAX_CONCURRENT_DOWNLOADS = 6;

/**
 * High-speed parallel background worker for:
 *  1. Streaming up to 4 authorized downloads concurrently into the local downloads/ folder
 *  2. Running scheduled discovery cycles (with automatic download enabled)
 *  3. Recovering interrupted jobs and expiring temporary files
 *  4. Updating live worker heartbeat in `system_settings`
 */
export function startBackgroundWorker(db, config, options = {}) {
  let stopped = false;
  let busyDiscovery = false;
  let timer = null;
  let lastCleanupAt = 0;
  const activeJobIds = new Set();

  async function updateHeartbeat(state = 'idle', details = {}) {
    try {
      const payload = {
        state,
        pid: process.pid,
        activeDownloads: activeJobIds.size,
        lastHeartbeatAt: new Date().toISOString(),
        ...details,
      };
      await db.run(
        `INSERT INTO system_settings (key, value_json, description, updated_at)
         VALUES ('worker_heartbeat', ?, 'Live background job runner heartbeat', datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')`,
        [JSON.stringify(payload)],
      );
    } catch {
      // ignore transient heartbeat failure
    }
  }

  async function pumpDownloadQueue() {
    if (stopped) return;
    const availableSlots = MAX_CONCURRENT_DOWNLOADS - activeJobIds.size;
    if (availableSlots <= 0) return;

    const queued = await db.all(
      `SELECT id FROM video_downloads WHERE status = 'queued' ORDER BY created_at ASC LIMIT ?`,
      [availableSlots + activeJobIds.size],
    );

    for (const row of queued) {
      if (stopped || activeJobIds.size >= MAX_CONCURRENT_DOWNLOADS) break;
      if (activeJobIds.has(row.id)) continue;

      activeJobIds.add(row.id);
      processDownloadJob(db, config, row.id, options)
        .catch((err) => console.error(`[Worker] Download ${row.id} failed:`, err.message))
        .finally(() => {
          activeJobIds.delete(row.id);
          // Immediately pick up next queued download when a slot frees up
          if (!stopped) pumpDownloadQueue().catch(() => {});
        });
    }
  }

  async function tick() {
    if (stopped) return;
    try {
      await updateHeartbeat(activeJobIds.size > 0 ? 'downloading' : 'running');

      // 1. Fill up to 4 concurrent local download slots
      await pumpDownloadQueue();

      // 2. Check scheduled discovery timer (auto-downloads discovered clips)
      if (!busyDiscovery) {
        const schedRow = await db.get(`SELECT value_json FROM system_settings WHERE key = 'discovery_scheduler'`);
        const sched = safeJsonParse(schedRow?.value_json, {}) || {};
        if (sched.enabled) {
          const intervalMs = Math.max(5, Number(sched.intervalMinutes || 60)) * 60 * 1000;
          const lastRunMs = sched.lastScheduledRunAt ? new Date(sched.lastScheduledRunAt).getTime() : 0;
          if (!lastRunMs || Date.now() - lastRunMs >= intervalMs) {
            busyDiscovery = true;
            try {
              await runDiscoveryCycle(db, config, {
                triggerType: 'scheduled',
                autoDownload: true,
                onDownloadQueued: () => pumpDownloadQueue().catch(() => {}),
              });
            } catch (err) {
              console.error('[Worker] Scheduled discovery cycle failed:', err.message);
            } finally {
              busyDiscovery = false;
            }
          }
        }
      }

      // 3. Periodic temp file cleanup (every 15 minutes; skips files with expires_at = NULL)
      if (Date.now() - lastCleanupAt > 15 * 60 * 1000) {
        lastCleanupAt = Date.now();
        await cleanupExpiredDownloads(db);
      }

      await updateHeartbeat(activeJobIds.size > 0 ? 'downloading' : 'idle');
    } catch (err) {
      console.error('[Worker] Loop error:', err.message);
      await updateHeartbeat('error', { lastError: err.message });
    }
  }

  recoverInterruptedDownloads(db)
    .then((count) => {
      if (count > 0) console.log(`[Worker] Recovered ${count} interrupted download job(s).`);
      return tick();
    })
    .catch((err) => console.error('[Worker] Recovery failed:', err.message));

  timer = setInterval(tick, Math.min(1000, config.workerPollIntervalMs));

  return {
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
    triggerTick() {
      pumpDownloadQueue().catch(() => {});
    },
  };
}

// Standalone execution: `npm run worker`
const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  loadDotEnv();
  const config = getConfig(process.env);
  const schemaSql = fs.readFileSync(path.join(BACKEND_ROOT, 'db', 'schema.sql'), 'utf8');
  const db = await openLocalDatabase(config.databasePath, schemaSql);
  await seedDatabase(db, config);

  console.log(`[Worker] Parallel download worker started (concurrency=${MAX_CONCURRENT_DOWNLOADS}).`);
  const worker = startBackgroundWorker(db, config);

  const shutdown = async () => {
    console.log('[Worker] Shutting down...');
    worker.stop();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
