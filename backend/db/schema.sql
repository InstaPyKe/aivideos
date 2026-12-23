-- ==============================================================================
-- ClipFlow AI — Local SQLite Schema (Direct Video URLs & RSS Video Feeds)
-- ==============================================================================
PRAGMA foreign_keys = ON;

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  is_active INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- Sessions (HttpOnly cookie + CSRF token)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);

-- 2. User Preferences
CREATE TABLE IF NOT EXISTS user_preferences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  preferred_categories_json TEXT NOT NULL DEFAULT '[]',
  preferred_languages_json TEXT NOT NULL DEFAULT '["en"]',
  max_duration_sec INTEGER NOT NULL DEFAULT 600,
  min_relevance_score INTEGER NOT NULL DEFAULT 0,
  default_caption_mode TEXT NOT NULL DEFAULT 'original' CHECK (default_caption_mode IN ('original', 'transcript', 'ai_generated')),
  hide_sensitive INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 3. Categories
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_categories_active ON categories(is_active, sort_order);

-- 4. Video Sources (RSS/Atom video feeds)
CREATE TABLE IF NOT EXISTS video_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'rss_feed' CHECK (source_type IN ('rss_feed', 'direct_url')),
  url TEXT NOT NULL UNIQUE,
  category_slug TEXT NOT NULL DEFAULT 'trending-discussions',
  is_active INTEGER NOT NULL DEFAULT 1,
  last_sync_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'ready',
  last_error TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_video_sources_active ON video_sources(is_active);

-- 5. Encrypted Credentials (used for optional AI provider keys)
CREATE TABLE IF NOT EXISTS platform_credentials (
  id TEXT PRIMARY KEY,
  platform_slug TEXT NOT NULL,
  credential_key TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  iv TEXT NOT NULL,
  is_configured INTEGER NOT NULL DEFAULT 1,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(platform_slug, credential_key),
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_creds_slug ON platform_credentials(platform_slug);

-- 6. Discovery Keywords (used for relevance scoring & filtering)
CREATE TABLE IF NOT EXISTS discovery_keywords (
  id TEXT PRIMARY KEY,
  keyword TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  language TEXT NOT NULL DEFAULT 'en',
  is_active INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 5,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

-- 7. Discovery Jobs
CREATE TABLE IF NOT EXISTS discovery_jobs (
  id TEXT PRIMARY KEY,
  trigger_type TEXT NOT NULL CHECK (trigger_type IN ('manual', 'scheduled', 'direct_import')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed')),
  sources_json TEXT NOT NULL DEFAULT '[]',
  target_count INTEGER NOT NULL DEFAULT 20,
  discovered_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_discovery_jobs_status ON discovery_jobs(status, created_at DESC);

-- 8. Discovered Videos (Downloadable direct video items)
CREATE TABLE IF NOT EXISTS discovered_videos (
  id TEXT PRIMARY KEY,
  source_id TEXT,
  source_type TEXT NOT NULL DEFAULT 'direct_url' CHECK (source_type IN ('open_archive', 'open_wikimedia', 'rss_feed', 'direct_url')),
  source_name TEXT NOT NULL DEFAULT 'Direct URL',
  external_video_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  normalized_url TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  creator_name TEXT NOT NULL DEFAULT 'Creator',
  thumbnail_url TEXT,
  published_at TEXT,
  duration_sec INTEGER,
  width INTEGER,
  height INTEGER,
  language TEXT NOT NULL DEFAULT 'unknown',
  category_slug TEXT NOT NULL DEFAULT 'trending-discussions',
  ai_summary TEXT NOT NULL DEFAULT '',
  ai_subject TEXT NOT NULL DEFAULT '',
  ai_relevance_score REAL NOT NULL DEFAULT 50,
  recency_score REAL NOT NULL DEFAULT 50,
  combined_score REAL NOT NULL DEFAULT 50,
  ai_analysis_mode TEXT NOT NULL DEFAULT 'heuristic' CHECK (ai_analysis_mode IN ('ai', 'heuristic')),
  is_sensitive INTEGER NOT NULL DEFAULT 0,
  sensitive_reason TEXT,
  download_eligibility TEXT NOT NULL DEFAULT 'permitted' CHECK (download_eligibility IN ('permitted', 'unavailable')),
  download_eligibility_reason TEXT NOT NULL DEFAULT 'Direct video media URL ready for local download.',
  authorized_media_url TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  caption_norm_hash TEXT,
  media_fingerprint TEXT,
  perceptual_hash TEXT,
  status TEXT NOT NULL DEFAULT 'discovered' CHECK (status IN ('discovered', 'reviewed', 'downloaded', 'caption_copied', 'posted', 'skipped', 'unavailable')),
  is_hidden INTEGER NOT NULL DEFAULT 0,
  reported_reason TEXT,
  discovery_job_id TEXT,
  discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_type, external_video_id),
  FOREIGN KEY (source_id) REFERENCES video_sources(id) ON DELETE SET NULL,
  FOREIGN KEY (discovery_job_id) REFERENCES discovery_jobs(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_status ON discovered_videos(status, is_hidden);
CREATE INDEX IF NOT EXISTS idx_videos_score ON discovered_videos(combined_score DESC, discovered_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_published ON discovered_videos(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_videos_norm_url ON discovered_videos(normalized_url);
CREATE INDEX IF NOT EXISTS idx_videos_caption_hash ON discovered_videos(caption_norm_hash);
CREATE INDEX IF NOT EXISTS idx_videos_media_fp ON discovered_videos(media_fingerprint);
CREATE INDEX IF NOT EXISTS idx_videos_phash ON discovered_videos(perceptual_hash);

-- 9. Video Captions
CREATE TABLE IF NOT EXISTS video_captions (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('original', 'transcript', 'ai_generated')),
  variant TEXT NOT NULL DEFAULT 'default',
  content TEXT NOT NULL,
  hashtags_json TEXT NOT NULL DEFAULT '[]',
  model_used TEXT,
  language TEXT NOT NULL DEFAULT 'unknown',
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE,
  FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_captions_video ON video_captions(video_id, source_type, created_at DESC);

-- 10. Video Downloads (saved to local downloads/ folder)
CREATE TABLE IF NOT EXISTS video_downloads (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  user_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'downloading', 'completed', 'failed', 'cancelled')),
  media_url TEXT NOT NULL,
  file_path TEXT,
  file_name TEXT,
  mime_type TEXT,
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  bytes_downloaded INTEGER NOT NULL DEFAULT 0,
  progress_pct INTEGER NOT NULL DEFAULT 0,
  sha256_hash TEXT,
  perceptual_hash TEXT,
  error_message TEXT,
  started_at TEXT,
  completed_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_downloads_video ON video_downloads(video_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_status ON video_downloads(status, created_at ASC);

-- 11. Saved Videos / Collections
CREATE TABLE IF NOT EXISTS saved_videos (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  collection_name TEXT NOT NULL DEFAULT 'Saved',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, video_id, collection_name),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE
);

-- 12. Processing History
CREATE TABLE IF NOT EXISTS processing_history (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('discovered', 'reviewed', 'downloaded', 'caption_copied', 'posted', 'skipped', 'unavailable', 'hidden', 'unhidden', 'reported', 'saved')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_history_user ON processing_history(user_id, created_at DESC);

-- 13. System Settings
CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL
);

-- 14. API / Feed Usage Logs
CREATE TABLE IF NOT EXISTS api_usage_logs (
  id TEXT PRIMARY KEY,
  platform_slug TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status_code INTEGER,
  quota_cost INTEGER NOT NULL DEFAULT 1,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  success INTEGER NOT NULL DEFAULT 1,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_api_usage_created ON api_usage_logs(created_at DESC);

-- 15. Audit Logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  ip_address TEXT,
  user_agent TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
