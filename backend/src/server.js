import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKEND_ROOT, PROJECT_ROOT, getConfig, loadDotEnv } from './config.js';
import { openLocalDatabase } from './db/database.js';
import { seedDatabase } from './db/seed.js';
import { createApiRouter } from './router.js';
import { startBackgroundWorker } from './worker-runner.js';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
};

/**
 * Starts the local Node.js HTTP server serving both:
 *  - `/api/*` backend REST API
 *  - Static frontend files from project root (`index.html`, `styles.css`, `js/*`)
 * Optionally runs the embedded background download & scheduler worker.
 */
export async function createAppServer(options = {}) {
  const config = options.config || getConfig(process.env);
  const schemaSql = fs.readFileSync(path.join(BACKEND_ROOT, 'db', 'schema.sql'), 'utf8');
  const db = options.db || await openLocalDatabase(config.databasePath, schemaSql);
  await seedDatabase(db, config);

  let workerHandle = null;
  if (options.enableWorker ?? config.enableEmbeddedWorker) {
    workerHandle = startBackgroundWorker(db, config, {
      allowLocalhostForTests: Boolean(options.allowLocalhostForTests),
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });
  }

  const handleApi = createApiRouter({
    db,
    config,
    hooks: {
      fetchImpl: options.fetchImpl || globalThis.fetch,
      platformOverrides: options.platformOverrides || null,
      allowLocalhostForTests: Boolean(options.allowLocalhostForTests),
      onDownloadQueued() {
        if (workerHandle) workerHandle.triggerTick();
      },
      serveDownloadFile(downloadRow, corsHeaders) {
        if (!downloadRow.file_path || !fs.existsSync(downloadRow.file_path)) {
          return new Response(JSON.stringify({ error: 'Downloaded file not found on disk.' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }
        const stat = fs.statSync(downloadRow.file_path);
        const safeName = (downloadRow.file_name || 'video.mp4').replace(/[^a-zA-Z0-9._-]/g, '_');
        return {
          __streamFilePath: downloadRow.file_path,
          status: 200,
          headers: {
            'Content-Type': downloadRow.mime_type || 'application/octet-stream',
            'Content-Length': String(stat.size),
            'Content-Disposition': `attachment; filename="${safeName}"`,
            'Cache-Control': 'private, no-store',
            ...corsHeaders,
          },
        };
      },
    },
  });

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || `${config.host}:${config.port}`;
      const fullUrl = `http://${host}${req.url || '/'}`;
      const parsed = new URL(fullUrl);

      if (parsed.pathname.startsWith('/api/')) {
        const chunks = [];
        let totalLen = 0;
        for await (const chunk of req) {
          totalLen += chunk.length;
          if (totalLen > 1024 * 1024) {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Request body too large.' }));
            return;
          }
          chunks.push(chunk);
        }
        const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          headers.set(k, Array.isArray(v) ? v.join(', ') : v);
        }

        const webReq = new Request(fullUrl, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
        });

        const webRes = await handleApi(webReq, { ip: req.socket.remoteAddress || '127.0.0.1' });

        // Handle direct binary download file streaming without buffering in memory
        if (webRes && webRes.__streamFilePath) {
          res.writeHead(webRes.status, webRes.headers);
          fs.createReadStream(webRes.__streamFilePath).pipe(res);
          return;
        }

        const outHeaders = {};
        webRes.headers.forEach((value, key) => {
          outHeaders[key] = value;
        });
        res.writeHead(webRes.status, outHeaders);
        const arrBuf = await webRes.arrayBuffer();
        res.end(Buffer.from(arrBuf));
        return;
      }

      // Serve static frontend files from PROJECT_ROOT (blocking access to backend/ and dotfiles)
      serveStaticFrontend(parsed.pathname, res);
    } catch (err) {
      console.error('[HTTP Server Error]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unexpected server error.' }));
      }
    }
  });

  return {
    server,
    db,
    config,
    worker: workerHandle,
    async listen(port = config.port, host = config.host) {
      await new Promise((resolve) => server.listen(port, host, resolve));
      const addr = server.address();
      return { port: addr.port, host: addr.address };
    },
    async close() {
      if (workerHandle) workerHandle.stop();
      await new Promise((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}

function serveStaticFrontend(pathname, res) {
  let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  relPath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');

  // Block direct static access to backend files, downloads folder, env files, or hidden directories
  const firstSegment = relPath.split(/[\\/]/)[0].toLowerCase();
  if (
    firstSegment === 'backend' ||
    firstSegment === 'downloads' ||
    firstSegment.startsWith('.') ||
    relPath.toLowerCase().includes('.env')
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  let filePath = path.join(PROJECT_ROOT, relPath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback for top-level navigation paths without extensions
    if (!path.extname(relPath)) {
      filePath = path.join(PROJECT_ROOT, 'index.html');
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = STATIC_MIME[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(filePath).pipe(res);
}

export function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info && info.family === 'IPv4' && !info.internal && info.address && !info.address.startsWith('169.254.')) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

// Run when executed directly (`npm start`)
const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  loadDotEnv();
  const config = getConfig(process.env);
  const app = await createAppServer({ config });
  const addr = await app.listen(config.port, config.host);
  const localHostDisplay = addr.host === '0.0.0.0' || addr.host === '::' ? '127.0.0.1' : addr.host;
  const lanUrls = getLanUrls(addr.port);
  console.log(`AI Video Discovery & Repost Assistant running at http://${localHostDisplay}:${addr.port}`);
  if (lanUrls.length) {
    console.log(`Mobile LAN URL(s) on same Wi-Fi: ${lanUrls.join(' , ')}`);
  }
  console.log(`Database: ${config.databasePath}`);
  console.log(`Local downloads folder: ${config.downloadStorageDir}`);
  console.log(`Embedded background worker: ${config.enableEmbeddedWorker ? 'enabled' : 'disabled (run npm run worker separately)'}`);

  const shutdown = async () => {
    console.log('\nShutting down server...');
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
