import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openLocalDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { decryptSecret, encryptSecret, hashPassword, verifyPassword } from '../src/utils/crypto.js';
import { validateExternalMediaUrl } from '../src/utils/ssrf.js';
import {
  captionSimilarity,
  computeMediaPerceptualHash,
  hammingDistanceHex,
  normalizeSourceUrl,
} from '../src/services/duplicateService.js';
import { parseVideoFeedXml } from '../src/services/feedSourceService.js';
import { parseSearchInputForLink } from '../src/services/linkSeedService.js';
import {
  DEFAULT_BATCH_SIZE,
  isCleanOpenLicensedVideo,
  isComedyContent,
  isEuropeOrUsaCreator,
  isValidShortComedyDuration,
  isVerticalPhoneVideo,
  isYouthSocialComedy,
} from '../src/services/openDiscoveryService.js';
import { importDirectVideo, runDiscoveryCycle } from '../src/services/discoveryService.js';
import { generateAndStoreAiCaption, getVideoCaptions } from '../src/services/captionService.js';
import { getConfig } from '../src/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const schemaSql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');

async function createMemoryDb() {
  const db = await openLocalDatabase(':memory:', schemaSql);
  const config = getConfig({ ENCRYPTION_KEY: 'test-encryption-key-32-chars-minimum!!' });
  await seedDatabase(db, config);
  return { db, config };
}

test('Security: PBKDF2 password hashing and AES-256-GCM encryption at rest', async () => {
  const { hash, salt } = await hashPassword('SuperSecurePass123!');
  assert.notEqual(hash, 'SuperSecurePass123!');
  assert.equal(await verifyPassword('SuperSecurePass123!', hash, salt), true);
  assert.equal(await verifyPassword('WrongPass123!', hash, salt), false);

  const key = 'test-master-secret-key-for-aes-gcm-encryption';
  const enc = await encryptSecret('sk-ai-secret-value-999', key);
  assert.notEqual(enc.encryptedValue, 'sk-ai-secret-value-999');
  assert.equal(await decryptSecret(enc.encryptedValue, enc.iv, key), 'sk-ai-secret-value-999');
});

test('Security: SSRF guard blocks loopback, private IPs, metadata endpoints, and non-HTTP schemes', async () => {
  const blockedUrls = [
    'http://127.0.0.1/secret.mp4',
    'http://localhost:8080/video.mp4',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.12/internal.mp4',
    'http://192.168.1.5/clip.mp4',
    'file:///etc/passwd',
    'http://user:pass@example.com/video.mp4',
  ];

  for (const u of blockedUrls) {
    const res = await validateExternalMediaUrl(u);
    assert.equal(res.valid, false, `Expected ${u} to be blocked`);
  }
});

test('RSS/Atom video parser extracts ONLY entries with direct downloadable video enclosures', () => {
  const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
  <rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
    <channel>
      <title>Open Tech Clips</title>
      <item>
        <title>Direct MP4 Episode</title>
        <guid>ep-1</guid>
        <description><![CDATA[<p>Watch this demo #tech #ai</p>]]></description>
        <pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate>
        <itunes:duration>01:30</itunes:duration>
        <enclosure url="https://cdn.example.org/videos/ep1.mp4" type="video/mp4" length="4096000" />
        <media:thumbnail url="https://cdn.example.org/thumbs/ep1.jpg" />
      </item>
      <item>
        <title>Audio Only Post (Should Be Skipped)</title>
        <guid>ep-2</guid>
        <enclosure url="https://cdn.example.org/audio/ep2.mp3" type="audio/mpeg" />
      </item>
      <item>
        <title>Text Article Without Video (Should Be Skipped)</title>
        <guid>ep-3</guid>
        <link>https://example.org/article-3</link>
      </item>
    </channel>
  </rss>`;

  const parsed = parseVideoFeedXml(sampleRss, { id: 'src_1', name: 'Open Tech Clips', url: 'https://cdn.example.org/feed.xml' });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, 'Direct MP4 Episode');
  assert.equal(parsed[0].authorizedMediaUrl, 'https://cdn.example.org/videos/ep1.mp4');
  assert.equal(parsed[0].downloadEligibility, 'permitted');
  assert.equal(parsed[0].durationSec, 90);
  assert.equal(parsed[0].thumbnailUrl, 'https://cdn.example.org/thumbs/ep1.jpg');
});

test('Duplicate detection filters identical direct URLs and near-duplicate captions', async () => {
  const { db, config } = await createMemoryDb();

  assert.equal(normalizeSourceUrl('https://cdn.example.com/clip.mp4?utm_source=test'), 'https://cdn.example.com/clip.mp4');
  assert.ok(captionSimilarity(
    'This new artificial intelligence robot solves Rubik cube in one second flat',
    'This new artificial intelligence robot solves Rubik cube in one second flat!',
  ) > 0.9);

  const sampleA = new Uint8Array(2048).map((_, i) => (i * 13) % 255);
  const pHashA = computeMediaPerceptualHash(sampleA);
  assert.equal(pHashA.length, 16);
  assert.equal(hammingDistanceHex(pHashA, pHashA), 0);

  const mockHeadFetch = async () => new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '50000' } });

  const first = await importDirectVideo(db, config, {
    url: 'http://127.0.0.1:9999/robot-demo.mp4',
    title: 'Robot Demo Clip',
    description: 'Robotics lab showcase clip #tech',
  }, { allowLocalhostForTests: true, fetchImpl: mockHeadFetch });
  assert.equal(first.ok, true);

  const dup = await importDirectVideo(db, config, {
    url: 'http://127.0.0.1:9999/robot-demo.mp4?utm_medium=share',
    title: 'Robot Demo Clip',
    description: 'Duplicate import',
  }, { allowLocalhostForTests: true, fetchImpl: mockHeadFetch });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'DUPLICATE_VIDEO');

  await db.close();
});

test('Captions: preserves original caption, rejects AI generation when unconfigured, generates when configured', async () => {
  const { db, config } = await createMemoryDb();
  const mockHeadFetch = async () => new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4' } });

  const imp = await importDirectVideo(db, config, {
    url: 'http://127.0.0.1:9999/morning.mp4',
    title: 'Morning Habits Clip',
    description: 'Three simple habits to start your morning focused. #motivation #habits',
    creatorName: 'Focus Lab',
  }, { allowLocalhostForTests: true, fetchImpl: mockHeadFetch });

  const video = await db.get('SELECT * FROM discovered_videos WHERE id = ?', [imp.videoId]);
  const origCaptions = await getVideoCaptions(db, video.id);
  assert.equal(origCaptions.length, 1);
  assert.equal(origCaptions[0].sourceType, 'original');

  const unconfigured = await generateAndStoreAiCaption(db, config, { video, action: 'generate' });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.code, 'AI_UNCONFIGURED');

  const aiConfig = getConfig({ AI_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-123' });
  const mockOpenAiFetch = async () => new Response(JSON.stringify({
    choices: [{
      message: {
        content: JSON.stringify({
          caption: 'Start your morning stronger with these 3 habits. Credit: Focus Lab.',
          hashtags: ['#Productivity', '#Motivation'],
        }),
      },
    }],
  }), { status: 200 });

  const aiRes = await generateAndStoreAiCaption(db, aiConfig, { video, action: 'engaging', fetchImpl: mockOpenAiFetch });
  assert.equal(aiRes.ok, true);
  assert.equal(aiRes.caption.sourceType, 'ai_generated');

  await db.close();
});

test('Strict filters: vertical 9:16 phone dimensions, 10s–40s short duration, and funny comedy content', () => {
  assert.equal(isVerticalPhoneVideo(1080, 1920), true);
  assert.equal(isVerticalPhoneVideo(720, 1280), true);
  assert.equal(isVerticalPhoneVideo(1080, 2340), true);
  assert.equal(isVerticalPhoneVideo(1920, 1080), false);
  assert.equal(isVerticalPhoneVideo(1080, 1080), false);
  assert.equal(isVerticalPhoneVideo(null, null), false);

  assert.equal(isValidShortComedyDuration(10), true);
  assert.equal(isValidShortComedyDuration(25), true);
  assert.equal(isValidShortComedyDuration(40), true);
  assert.equal(isValidShortComedyDuration(9), false);
  assert.equal(isValidShortComedyDuration(41), false);
  assert.equal(isValidShortComedyDuration(120), false);
  assert.equal(isValidShortComedyDuration(null), false);

  assert.equal(isComedyContent('Hilarious prank skit comedy'), true);
  assert.equal(isComedyContent('Annual quarterly tax report lecture'), false);
  assert.equal(isYouthSocialComedy('Funny college prank with friends #funny #pov'), true);
  assert.equal(isYouthSocialComedy('Retirement home comedy roast'), false);
  assert.equal(isYouthSocialComedy('Toddler nursery rhyme funny song'), false);

  assert.equal(DEFAULT_BATCH_SIZE, 20);
  assert.equal(isCleanOpenLicensedVideo({ title: 'Funny UK Skit', license: 'CC BY 4.0' }), true);
  assert.equal(isCleanOpenLicensedVideo({ title: 'Funny Clip with Shutterstock Watermark', license: 'CC0' }), false);
  assert.equal(isCleanOpenLicensedVideo({ title: 'Comedy Clip', license: 'CC BY-NC-ND 4.0' }), false);
  assert.equal(isEuropeOrUsaCreator({ title: 'London Street Comedy', creator: 'London Comic', language: 'en' }), true);
  assert.equal(isEuropeOrUsaCreator({ title: '搞笑视频 comedy', creator: 'Creator', language: 'zh' }), false);
});

test('Open no-key discovery discovers ONLY 10s–40s vertical funny comedy videos (rejects non-comedy, landscape, too short/long)', async () => {
  const { db, config } = await createMemoryDb();

  const mockOpenFetch = async (url) => {
    const u = String(url);
    if (u.includes('commons.wikimedia.org')) {
      return new Response(JSON.stringify({
        query: {
          pages: {
            9001: {
              pageid: 9001,
              title: 'File:Funny_Cat_Comedy_Skit.webm',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Funny_Cat_Comedy_Skit.webm',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Funny_Cat_Comedy_Skit.webm',
                thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Funny_Cat_Comedy_Skit.webm/540px.jpg',
                mime: 'video/webm',
                width: 1080,
                height: 1920,
                size: 4200000,
                duration: 24,
                extmetadata: {
                  ObjectName: { value: 'Funny Cat Comedy Skit' },
                  ImageDescription: { value: '<p>Hilarious cat prank reaction caught on phone camera.</p>' },
                  Artist: { value: 'Open Comedy' },
                  LicenseShortName: { value: 'CC BY 4.0' },
                },
              }],
            },
            9002: {
              pageid: 9002,
              title: 'File:Too_Long_Comedy_60s.webm',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Too_Long_Comedy_60s.webm',
                mime: 'video/webm',
                width: 1080,
                height: 1920,
                size: 5000000,
                duration: 60, // rejected (> 40s)
                extmetadata: { ImageDescription: { value: 'Funny long clip' } },
              }],
            },
            9003: {
              pageid: 9003,
              title: 'File:Serious_Documentary_20s.webm',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Serious_Documentary_20s.webm',
                mime: 'video/webm',
                width: 1080,
                height: 1920,
                size: 3000000,
                duration: 20, // rejected (not comedy)
                extmetadata: { ImageDescription: { value: 'Bridge engineering inspection footage.' } },
              }],
            },
          },
        },
      }), { status: 200 });
    }
    if (u.includes('archive.org/advancedsearch.php')) {
      return new Response(JSON.stringify({
        response: {
          docs: [{
            identifier: 'funny_prank_short_2026',
            title: 'Hilarious Office Prank Laugh',
            description: 'Exact funny comedy skit captured in vertical mode.',
            creator: 'Comedy Archive',
            publicdate: '2026-01-15T12:00:00Z',
          }],
        },
      }), { status: 200 });
    }
    if (u.includes('archive.org/metadata/funny_prank_short_2026/files')) {
      return new Response(JSON.stringify({
        result: [
          { name: 'too_short_5s.mp4', format: 'MPEG4', width: '720', height: '1280', size: '1400000', length: '5' },
          { name: 'landscape_ignored.mp4', format: 'MPEG4', width: '1920', height: '1080', size: '9400000', length: '25' },
          { name: 'office_prank_short.mp4', format: 'MPEG4', width: '720', height: '1280', size: '5400000', length: '32.0' },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await runDiscoveryCycle(db, config, {
    query: 'funny prank',
    includeOpenSources: true,
    autoDownload: false,
    fetchImpl: mockOpenFetch,
    urlValidator: async (u) => ({ valid: true, url: u }),
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.discoveredCount, 2);

  const videos = await db.all('SELECT * FROM discovered_videos ORDER BY source_type ASC');
  assert.equal(videos.length, 2);
  for (const v of videos) {
    assert.equal(v.category_slug, 'comedy');
    assert.ok(v.duration_sec >= 10 && v.duration_sec <= 40);
    assert.ok(v.height > v.width);
  }
  const iaVid = videos.find((v) => v.source_type === 'open_archive');
  assert.ok(iaVid.authorized_media_url.endsWith('/office_prank_short.mp4'));
  assert.equal(iaVid.duration_sec, 32);

  const iaCaps = await getVideoCaptions(db, iaVid.id);
  assert.equal(iaCaps[0].sourceType, 'original');
  assert.equal(iaCaps[0].content, 'Exact funny comedy skit captured in vertical mode.');

  await db.close();
});

test('Link-seeded discovery handles TikTok Lite comedy short share text (vm.tiktok.com/ZSsWqqdgq/) -> 10s–40s vertical comedy videos', async () => {
  const { db, config } = await createMemoryDb();

  const rawShareText = 'https://vm.tiktok.com/ZSsWqqdgq/ This post is shared via TikTok Lite. Download TikTok Lite to enjoy more posts: https://www.tiktok.com/tiktoklite';
  const parsed = parseSearchInputForLink(rawShareText);
  assert.equal(parsed.hasLink, true);
  assert.equal(parsed.seedUrl, 'https://vm.tiktok.com/ZSsWqqdgq/');

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('vm.tiktok.com/ZSsWqqdgq')) {
      const resp = new Response('<html><head><title>TikTok</title></head></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
      Object.defineProperty(resp, 'url', { value: 'https://www.tiktok.com/@comic/video/7400000099' });
      return resp;
    }
    if (u.includes('tiktok.com/oembed')) {
      return new Response(JSON.stringify({
        title: 'Funny prank skit with friends laughing #comedy #funny #prank',
        author_name: 'Daily Comic',
      }), { status: 200 });
    }
    if (u.includes('commons.wikimedia.org')) {
      return new Response(JSON.stringify({
        query: {
          pages: {
            5501: {
              pageid: 5501,
              title: 'File:Funny_Friends_Prank_Skit.webm',
              imageinfo: [{
                url: 'https://upload.wikimedia.org/wikipedia/commons/1/12/Funny_Friends_Prank_Skit.webm',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Funny_Friends_Prank_Skit.webm',
                mime: 'video/webm',
                width: 1080,
                height: 1920,
                size: 3200000,
                duration: 18,
                extmetadata: {
                  ObjectName: { value: 'Funny Friends Prank Skit' },
                  ImageDescription: { value: 'Hilarious comedy prank moment among friends.' },
                  Artist: { value: 'Open Comedy' },
                  LicenseShortName: { value: 'CC BY 4.0' },
                },
              }],
            },
          },
        },
      }), { status: 200 });
    }
    if (u.includes('archive.org/advancedsearch.php')) {
      return new Response(JSON.stringify({ response: { docs: [] } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await runDiscoveryCycle(db, config, {
    query: rawShareText,
    includeOpenSources: true,
    autoDownload: false,
    fetchImpl: mockFetch,
    urlValidator: async (u) => ({ valid: true, url: u }),
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.seedContext.platform, 'TikTok');
  assert.equal(res.discoveredCount, 1);

  const vids = await db.all('SELECT * FROM discovered_videos');
  assert.equal(vids[0].category_slug, 'comedy');
  assert.equal(vids[0].duration_sec, 18);
  assert.equal(vids[0].width, 1080);
  assert.equal(vids[0].height, 1920);

  await db.close();
});

test('Discover More advances persistent pagination cursor (gsroffset & page) to sync fresh unseen videos', async () => {
  const { db, config } = await createMemoryDb();
  const seenOffsets = new Set();

  const mockPagedFetch = async (url) => {
    const u = String(url);
    if (u.includes('commons.wikimedia.org')) {
      const parsed = new URL(u);
      const offset = Number(parsed.searchParams.get('gsroffset') || 0);
      seenOffsets.add(offset);
      const pageId = offset === 0 ? 7001 : 7002;
      return new Response(JSON.stringify({
        query: {
          pages: {
            [pageId]: {
              pageid: pageId,
              title: `File:Funny_Vertical_Batch_${pageId}.webm`,
              imageinfo: [{
                url: `https://upload.wikimedia.org/wikipedia/commons/1/12/Funny_Batch_${pageId}.webm`,
                descriptionurl: `https://commons.wikimedia.org/wiki/File:Funny_Batch_${pageId}.webm`,
                mime: 'video/webm',
                width: 1080,
                height: 1920,
                size: 2000000,
                duration: 22,
                extmetadata: {
                  ObjectName: { value: `Funny Skit Batch ${pageId}` },
                  ImageDescription: { value: `Hilarious short comedy clip number ${pageId} from UK creator.` },
                  Artist: { value: 'London Comic' },
                  LicenseShortName: { value: 'CC0' },
                },
              }],
            },
          },
        },
      }), { status: 200 });
    }
    if (u.includes('archive.org/advancedsearch.php')) {
      return new Response(JSON.stringify({ response: { docs: [] } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // Run 1: initial discovery (offset 0)
  const run1 = await runDiscoveryCycle(db, config, {
    discoverMore: false,
    autoDownload: false,
    fetchImpl: mockPagedFetch,
    urlValidator: async (u) => ({ valid: true, url: u }),
  });
  assert.equal(run1.discoveredCount, 1);
  assert.equal(run1.discoveredVideoIds.length, 1);

  // Run 2: Discover More -> advances offset to 50 and syncs brand-new clip 7002!
  const run2 = await runDiscoveryCycle(db, config, {
    discoverMore: true,
    autoDownload: false,
    fetchImpl: mockPagedFetch,
    urlValidator: async (u) => ({ valid: true, url: u }),
  });
  assert.equal(run2.discoveredCount, 1);
  assert.ok(seenOffsets.has(0) && seenOffsets.has(50), 'Expected Discover More to advance gsroffset from 0 to 50');

  const total = await db.get('SELECT COUNT(*) AS c FROM discovered_videos');
  assert.equal(total.c, 2);

  await db.close();
});

test('Natural API discovery skips Gemini AI planner and runs clean keyword search when discover runs', async () => {
  const { db, config } = await createMemoryDb();
  const geminiConfig = { ...config, ai: { ...config.ai, provider: 'gemini', geminiApiKey: 'AIzaTestKey123', geminiModel: 'gemini-2.5-flash' } };
  let geminiCalled = false;
  const requestedQueries = [];

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('generativelanguage.googleapis.com')) {
      geminiCalled = true;
      return new Response('{}', { status: 500 });
    }
    if (u.includes('archive.org/advancedsearch.php')) {
      const qParam = new URL(u).searchParams.get('q') || '';
      requestedQueries.push(qParam);
      return new Response(JSON.stringify({ response: { docs: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
  };

  const res = await runDiscoveryCycle(db, geminiConfig, {
    query: '#funny',
    includeOpenSources: true,
    autoDownload: false,
    fetchImpl: mockFetch,
    urlValidator: async (u) => ({ valid: true, url: u }),
  });

  assert.equal(geminiCalled, false);
  assert.equal(res.aiPlan.usedAi, false);
  assert.ok(requestedQueries.some((q) => q.includes('funny')));

  await db.close();
});

test('Localhost API sync bridge (/api/local/*) allows localhost CORS and serves loopback clients only', async () => {
  const { db, config } = await createMemoryDb();
  const { createApiRouter } = await import('../src/router.js');
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('archive.org/advancedsearch.php')) {
      return new Response(JSON.stringify({
        response: {
          docs: [{
            identifier: 'local_sync_clip_1',
            title: 'Funny Street Skit #funny',
            description: 'Short vertical clip #shorts',
            creator: 'London Creator',
            language: 'en',
          }],
        },
      }), { status: 200 });
    }
    if (u.includes('archive.org/metadata/local_sync_clip_1/files')) {
      return new Response(JSON.stringify({
        result: [{ name: 'skit.mp4', width: 720, height: 1280, length: 20, size: 1200000 }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 });
  };

  const handler = createApiRouter({
    db,
    config,
    hooks: {
      fetchImpl: mockFetch,
      urlValidator: async (u) => ({ valid: true, url: u }),
    },
  });

  // External public IP should still be blocked from /api/local/*
  const blockedRes = await handler(new Request('http://127.0.0.1:8787/api/local/feed'), { ip: '203.0.113.5' });
  assert.equal(blockedRes.status, 403);

  // Mobile phone on same Wi-Fi LAN (10.x / 192.168.x) is allowed cleanly
  const mobileLanRes = await handler(
    new Request('http://10.238.15.239:8787/api/local/feed'),
    { ip: '::ffff:10.238.15.42' },
  );
  assert.equal(mobileLanRes.status, 200);

  // Localhost Flutter web browser origin gets CORS + discovered videos
  const discRes = await handler(
    new Request('http://127.0.0.1:8787/api/local/discover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:54321' },
      body: JSON.stringify({ query: '#funny', autoDownload: false }),
    }),
    { ip: '127.0.0.1' },
  );
  assert.equal(discRes.status, 200);
  assert.equal(discRes.headers.get('Access-Control-Allow-Origin'), 'http://localhost:54321');
  const discBody = await discRes.json();
  assert.equal(discBody.ok, true);
  assert.equal(discBody.videos.length, 1);

  await db.close();
});
