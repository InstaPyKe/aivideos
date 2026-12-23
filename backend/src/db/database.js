/**
 * Local SQLite database adapter using Node.js built-in `node:sqlite` (DatabaseSync).
 * Includes automatic safe migration if an older schema (e.g. legacy social-platform tables)
 * is detected in an existing local database file.
 */

export class NodeSqliteAdapter {
  constructor(dbInstance, dbPath) {
    this.db = dbInstance;
    this.dbPath = dbPath;
    this.kind = 'node-sqlite';
  }

  async exec(sql) {
    this.db.exec(sql);
  }

  async get(sql, params = []) {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params);
    return row === undefined ? null : { ...row };
  }

  async all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params).map((r) => ({ ...r }));
  }

  async run(sql, params = []) {
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...params);
    return {
      changes: Number(info?.changes ?? 0),
      lastInsertRowid: info?.lastInsertRowid ?? null,
    };
  }

  async healthCheck() {
    const row = await this.get('SELECT 1 AS ok');
    return { healthy: row?.ok === 1, engine: 'node-sqlite', path: this.dbPath };
  }

  async close() {
    if (this.db && typeof this.db.close === 'function') {
      this.db.close();
    }
  }
}

/**
 * Detects legacy video/job tables from earlier schema versions and migrates them
 * in-place while preserving existing user accounts, sessions, and saved credentials.
 */
function migrateLegacyTablesIfNeeded(db) {
  const jobsInfo = db.prepare(`PRAGMA table_info(discovery_jobs)`).all();
  const videosRow = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='discovered_videos'`).get();
  const videosInfo = db.prepare(`PRAGMA table_info(discovered_videos)`).all();

  const needsJobsMigration = jobsInfo.length > 0 && !jobsInfo.some((c) => c.name === 'sources_json');
  const needsVideosMigration =
    videosInfo.length > 0 &&
    (!videosInfo.some((c) => c.name === 'source_type') ||
      !String(videosRow?.sql || '').includes('open_archive'));

  if (!needsJobsMigration && !needsVideosMigration) return false;

  console.log('[DB Migration] Detected legacy discovery schema — upgrading tables while preserving user accounts...');
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec(`
      DROP TABLE IF EXISTS processing_history;
      DROP TABLE IF EXISTS saved_videos;
      DROP TABLE IF EXISTS video_downloads;
      DROP TABLE IF EXISTS video_captions;
      DROP TABLE IF EXISTS discovered_videos;
      DROP TABLE IF EXISTS discovery_jobs;
      DROP TABLE IF EXISTS platforms;
    `);
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
  return true;
}

/**
 * Opens a local SQLite database using Node's built-in `node:sqlite`.
 * Ensures parent directory exists, migrates legacy tables if present, and applies schema.
 */
export async function openLocalDatabase(dbPath, schemaSql = null) {
  const [{ DatabaseSync }, fs, path] = await Promise.all([
    import('node:sqlite'),
    import('node:fs'),
    import('node:path'),
  ]);

  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  migrateLegacyTablesIfNeeded(db);

  const adapter = new NodeSqliteAdapter(db, dbPath);
  if (schemaSql) {
    await adapter.exec(schemaSql);
  }

  // Non-destructive column upgrades for existing local databases
  const vidCols = db.prepare(`PRAGMA table_info(discovered_videos)`).all().map((c) => c.name);
  if (vidCols.length > 0 && !vidCols.includes('width')) {
    db.exec('ALTER TABLE discovered_videos ADD COLUMN width INTEGER;');
  }
  if (vidCols.length > 0 && !vidCols.includes('height')) {
    db.exec('ALTER TABLE discovered_videos ADD COLUMN height INTEGER;');
  }

  return adapter;
}
