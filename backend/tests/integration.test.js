import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAppServer } from '../src/server.js';
import { getConfig } from '../src/config.js';
import { processDownloadJob, recoverInterruptedDownloads } from '../src/services/downloadService.js';

function makeFakeMp4Buffer(size = 16384) {
  const buf = Buffer.alloc(size, 0x42);
  buf[0] = 0x00; buf[1] = 0x00; buf[2] = 0x00; buf[3] = 0x18;
  buf.write('ftypmp42', 4, 'ascii');
  return buf;
}

test('End-to-End Integration: RSS Video Feed Discovery, Direct URL Import, Local Folder Downloads, Auth/CSRF, and Job Recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivideos-local-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const dlDir = path.join(tmpDir, 'downloads');

  const mp4Bytes = makeFakeMp4Buffer(16384);
  let mediaPort = 0;

  const mediaServer = http.createServer((req, res) => {
    if (req.url === '/feed.xml') {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Local Test Video Feed</title>
          <item>
            <title>Feed Clip One</title>
            <guid>feed-clip-1</guid>
            <description>Direct MP4 clip from RSS feed #demo</description>
            <enclosure url="http://127.0.0.1:${mediaPort}/clip1.mp4" type="video/mp4" />
          </item>
          <item>
            <title>Non-Video Blog Post</title>
            <guid>blog-post-1</guid>
            <link>http://127.0.0.1:${mediaPort}/post</link>
          </item>
        </channel>
      </rss>`;
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      res.end(xml);
      return;
    }
    if (req.url === '/clip1.mp4' || req.url === '/direct-clip.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Bytes.length) });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(mp4Bytes);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => mediaServer.listen(0, '127.0.0.1', resolve));
  mediaPort = mediaServer.address().port;

  const config = getConfig({
    DATABASE_PATH: dbPath,
    DOWNLOAD_STORAGE_DIR: dlDir,
    ENCRYPTION_KEY: 'integration-test-encryption-key-32-chars!',
    SESSION_SECRET: 'integration-test-session-secret-32-chars!',
    ENABLE_EMBEDDED_WORKER: 'false',
  });

  const app = await createAppServer({ config, enableWorker: false, allowLocalhostForTests: true });
  const addr = await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Frontend serves index.html and blocks /backend and /downloads static exposure
    assert.equal((await fetch(`${baseUrl}/`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/backend/package.json`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/downloads/any.mp4`)).status, 403);

    // 2. Register initial admin user
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.com', username: 'owner', password: 'Password123!' }),
    });
    assert.equal(reg.status, 201);
    const cookie = reg.headers.get('set-cookie').split(';')[0];
    const regData = await reg.json();
    const csrf = regData.csrfToken;
    assert.equal(regData.user.role, 'admin');

    // 3. CSRF blocks mutating request without token
    const noCsrf = await fetch(`${baseUrl}/api/sources`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test', url: `http://127.0.0.1:${mediaPort}/feed.xml` }),
    });
    assert.equal(noCsrf.status, 403);

    // 4. Add RSS video feed & click Discover -> imports ONLY the video item (skips non-video blog post)
    const addSrc = await fetch(`${baseUrl}/api/sources`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Local Test Feed', url: `http://127.0.0.1:${mediaPort}/feed.xml` }),
    });
    assert.equal(addSrc.status, 201);

    const disc = await fetch(`${baseUrl}/api/discovery/run`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeOpenSources: false, autoDownload: true }),
    });
    assert.equal(disc.status, 200);
    const discJson = await disc.json();
    assert.equal(discJson.discoveredCount, 1);
    assert.equal(discJson.autoDownloadedCount, 1, 'Expected newly discovered video to auto-queue download');

    // 5. Direct MP4 URL import adds a second downloadable video
    const imp = await fetch(`${baseUrl}/api/videos/import`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${mediaPort}/direct-clip.mp4`,
        title: 'Direct MP4 Import',
        description: 'Ready to save locally',
      }),
    });
    assert.equal(imp.status, 201);

    // 6. Queue returns both videos, every single one permitted for download
    const listRes = await (await fetch(`${baseUrl}/api/videos`, { headers: { Cookie: cookie } })).json();
    assert.equal(listRes.videos.length, 2);
    assert.ok(listRes.videos.every((v) => v.downloadEligibility === 'permitted'));

    // 7. First video was ALREADY auto-queued on discovery — confirm duplicate prevention & process into downloads/
    const vid = listRes.videos.find((v) => v.sourceType === 'rss_feed');
    assert.ok(vid && vid.latestDownload && vid.latestDownload.status === 'queued');
    const dlId = vid.latestDownload.id;

    // Requesting download again while queued must NOT create a duplicate download
    const dupQueued = await fetch(`${baseUrl}/api/videos/${vid.id}/download`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(dupQueued.status, 200);
    assert.equal((await dupQueued.json()).reused, true);

    await processDownloadJob(app.db, config, dlId, { allowLocalhostForTests: true });

    const dlStatus = await (await fetch(`${baseUrl}/api/downloads/${dlId}`, { headers: { Cookie: cookie } })).json();
    assert.equal(dlStatus.download.status, 'completed');
    assert.ok(dlStatus.download.localPath.startsWith(dlDir));
    assert.equal(fs.existsSync(dlStatus.download.localPath), true);

    // 8. Authenticated file download serves exact bytes
    const fileRes = await fetch(`${baseUrl}/api/downloads/${dlId}/file`, { headers: { Cookie: cookie } });
    assert.equal(fileRes.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await fileRes.arrayBuffer()), mp4Bytes), 0);

    // 8b. Strict duplicate download prevention:
    // (a) Re-requesting download for same video reuses existing file (zero duplicate DB job or file)
    const dupSameVid = await fetch(`${baseUrl}/api/videos/${vid.id}/download`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(dupSameVid.status, 200);
    const dupSameJson = await dupSameVid.json();
    assert.equal(dupSameJson.reused, true);
    assert.equal(dupSameJson.duplicatePrevented, true);

    // (b) Downloading the second video (different URL, IDENTICAL MP4 bytes) must NOT create a second file on disk!
    const vid2 = listRes.videos.find((v) => v.id !== vid.id);
    const dl2Start = await fetch(`${baseUrl}/api/videos/${vid2.id}/download`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(dl2Start.status, 202);
    const dl2Id = (await dl2Start.json()).download.id;
    await processDownloadJob(app.db, config, dl2Id, { allowLocalhostForTests: true });

    const filesOnDisk = fs.readdirSync(dlDir).filter((f) => f.endsWith('.mp4'));
    assert.equal(filesOnDisk.length, 1, 'Expected only 1 physical MP4 file on disk when bytes are identical');

    // (c) Re-running RSS discovery after hiding/posting yields 0 duplicate discoveries
    await fetch(`${baseUrl}/api/videos/${vid.id}/hide`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: true }),
    });
    const reDisc = await fetch(`${baseUrl}/api/discovery/run`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeOpenSources: false }),
    });
    const reDiscJson = await reDisc.json();
    assert.equal(reDiscJson.discoveredCount, 0);
    assert.equal(reDiscJson.duplicateCount, 1);

    // 9. Clearing current videos hides active batch cleanly for organizing with new discoveries
    // without deleting saved MP4 files or allowing duplicate re-discovery
    const clearRes = await fetch(`${baseUrl}/api/videos/clear`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'current' }),
    });
    assert.equal(clearRes.status, 200);
    const clearJson = await clearRes.json();
    assert.equal(clearJson.ok, true);
    assert.equal(clearJson.clearedCount, 1); // vid2 was still visible; vid was already hidden

    const activeAfterClear = await (await fetch(`${baseUrl}/api/videos`, { headers: { Cookie: cookie } })).json();
    assert.equal(activeAfterClear.videos.length, 0);

    const archivedAfterClear = await (await fetch(`${baseUrl}/api/videos?processed=cleared`, { headers: { Cookie: cookie } })).json();
    assert.equal(archivedAfterClear.videos.length, 2);
    assert.equal(fs.existsSync(dlStatus.download.localPath), true, 'Downloaded MP4 file must stay safe on disk');

    // 10. Background recovery requeues interrupted downloads
    await app.db.run(
      `INSERT INTO video_downloads (id, video_id, status, media_url) VALUES ('dl_stuck_1', ?, 'downloading', ?)`,
      [vid.id, `http://127.0.0.1:${mediaPort}/clip1.mp4`],
    );
    assert.equal(await recoverInterruptedDownloads(app.db), 1);
  } finally {
    await app.close();
    await new Promise((resolve) => mediaServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
