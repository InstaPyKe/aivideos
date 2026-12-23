import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart';
import '../models/video_models.dart';
import '../services/discovery_filters.dart';
import '../utils/platform_file.dart';

class LocalDatabase {
  Database? _db;

  // Lightweight in-memory store used seamlessly when running on Flutter Web (`localhost`).
  final Map<String, Map<String, Object?>> _webVideos = {};
  final Map<String, Map<String, Object?>> _webCaptions = {};
  final Map<String, Map<String, Object?>> _webDownloads = {};
  final Map<String, Map<String, Object?>> _webRssSources = {};
  final Map<String, String> _webSettings = {};

  Future<Database> get db async {
    if (_db != null) return _db!;
    final dbDir = await getDatabasesPath();
    final dbPath = p.join(dbDir, 'clipflow_mobile.db');
    _db = await openDatabase(
      dbPath,
      version: 1,
      onCreate: (Database database, int version) async {
        await database.execute('''
          CREATE TABLE discovered_videos (
            id TEXT PRIMARY KEY,
            source_type TEXT NOT NULL,
            source_name TEXT NOT NULL,
            external_video_id TEXT NOT NULL,
            source_url TEXT NOT NULL,
            normalized_url TEXT NOT NULL,
            media_url TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            creator_name TEXT NOT NULL DEFAULT 'Creator',
            thumbnail_url TEXT,
            published_at TEXT,
            duration_sec INTEGER,
            width INTEGER,
            height INTEGER,
            license_name TEXT NOT NULL DEFAULT 'Open License',
            region_tag TEXT NOT NULL DEFAULT 'EU/US',
            caption_norm_hash TEXT,
            status TEXT NOT NULL DEFAULT 'discovered',
            is_hidden INTEGER NOT NULL DEFAULT 0,
            discovered_at TEXT NOT NULL,
            UNIQUE(source_type, external_video_id)
          )
        ''');

        await database.execute('''
          CREATE TABLE video_captions (
            id TEXT PRIMARY KEY,
            video_id TEXT NOT NULL,
            source_type TEXT NOT NULL,
            content TEXT NOT NULL,
            hashtags_csv TEXT NOT NULL DEFAULT '',
            model_used TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE
          )
        ''');

        await database.execute('''
          CREATE TABLE video_downloads (
            id TEXT PRIMARY KEY,
            video_id TEXT NOT NULL,
            status TEXT NOT NULL,
            media_url TEXT NOT NULL,
            file_path TEXT,
            file_name TEXT,
            file_size_bytes INTEGER NOT NULL DEFAULT 0,
            bytes_downloaded INTEGER NOT NULL DEFAULT 0,
            progress_pct INTEGER NOT NULL DEFAULT 0,
            sha256_hash TEXT,
            error_message TEXT,
            created_at TEXT NOT NULL,
            FOREIGN KEY (video_id) REFERENCES discovered_videos(id) ON DELETE CASCADE
          )
        ''');

        await database.execute('''
          CREATE TABLE rss_sources (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            url TEXT NOT NULL UNIQUE,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL
          )
        ''');

        await database.execute('''
          CREATE TABLE app_settings (
            key TEXT PRIMARY KEY,
            value_json TEXT NOT NULL
          )
        ''');

        await database.execute('CREATE INDEX idx_videos_status ON discovered_videos(status, is_hidden)');
        await database.execute('CREATE INDEX idx_videos_norm_url ON discovered_videos(normalized_url)');
        await database.execute('CREATE INDEX idx_videos_media_url ON discovered_videos(media_url)');
        await database.execute('CREATE INDEX idx_downloads_video ON video_downloads(video_id, created_at DESC)');
        await database.execute('CREATE INDEX idx_downloads_sha ON video_downloads(sha256_hash)');
      },
    );
    return _db!;
  }

  // ==================== Settings & Pagination Cursor ====================

  Future<Map<String, dynamic>> getSettingMap(String key, Map<String, dynamic> fallback) async {
    if (kIsWeb) {
      final raw = _webSettings[key];
      if (raw == null) return Map<String, dynamic>.from(fallback);
      try {
        return Map<String, dynamic>.from(jsonDecode(raw) as Map);
      } catch (_) {
        return Map<String, dynamic>.from(fallback);
      }
    }
    final database = await db;
    final rows = await database.query('app_settings', where: 'key = ?', whereArgs: [key], limit: 1);
    if (rows.isEmpty) return Map<String, dynamic>.from(fallback);
    try {
      return Map<String, dynamic>.from(jsonDecode(rows.first['value_json'] as String) as Map);
    } catch (_) {
      return Map<String, dynamic>.from(fallback);
    }
  }

  Future<void> saveSettingMap(String key, Map<String, dynamic> value) async {
    if (kIsWeb) {
      _webSettings[key] = jsonEncode(value);
      return;
    }
    final database = await db;
    await database.insert(
      'app_settings',
      {'key': key, 'value_json': jsonEncode(value)},
      conflictAlgorithm: ConflictAlgorithm.replace,
    );
  }

  // ==================== Duplicate-Safe Video Discovery ====================

  Future<Set<String>> getKnownExternalIds() async {
    if (kIsWeb) {
      return _webVideos.values
          .map((r) => (r['external_video_id'] as String? ?? '').trim())
          .where((s) => s.isNotEmpty)
          .toSet();
    }
    final database = await db;
    final rows = await database.query('discovered_videos', columns: ['external_video_id']);
    return rows.map((r) => (r['external_video_id'] as String? ?? '').trim()).where((s) => s.isNotEmpty).toSet();
  }

  Future<({Set<String> externalIds, Set<String> normalizedUrls, Set<String> captionHashes})>
      getKnownFingerprints() async {
    final Iterable<Map<String, Object?>> rows;
    if (kIsWeb) {
      rows = _webVideos.values;
    } else {
      final database = await db;
      rows = await database.query(
        'discovered_videos',
        columns: ['external_video_id', 'normalized_url', 'caption_norm_hash'],
      );
    }
    final extIds = <String>{};
    final urls = <String>{};
    final hashes = <String>{};
    for (final r in rows) {
      final ext = (r['external_video_id'] as String? ?? '').trim();
      final url = (r['normalized_url'] as String? ?? '').trim();
      final hash = (r['caption_norm_hash'] as String? ?? '').trim();
      if (ext.isNotEmpty) extIds.add(ext);
      if (url.isNotEmpty) urls.add(url);
      if (hash.isNotEmpty) hashes.add(hash);
    }
    return (externalIds: extIds, normalizedUrls: urls, captionHashes: hashes);
  }

  Future<bool> isDuplicateVideo(DiscoveredVideo candidate) async {
    final normMedia = DiscoveryFilters.normalizeUrl(candidate.mediaUrl);
    final normTitle = DiscoveryFilters.normalizeCaption(candidate.title);
    if (kIsWeb) {
      for (final r in _webVideos.values) {
        if (r['source_type'] == candidate.sourceType && r['external_video_id'] == candidate.externalVideoId) {
          return true;
        }
        if (r['normalized_url'] == candidate.normalizedUrl || r['media_url'] == candidate.mediaUrl) {
          return true;
        }
        if (candidate.captionNormHash != null && r['caption_norm_hash'] == candidate.captionNormHash) {
          return true;
        }
        if (DiscoveryFilters.normalizeUrl(r['media_url'] as String? ?? '') == normMedia) {
          return true;
        }
        if (normTitle.length >= 6 && DiscoveryFilters.normalizeCaption(r['title'] as String? ?? '') == normTitle) {
          final existingDur = r['duration_sec'] as int?;
          if (candidate.durationSec == null || existingDur == null || (candidate.durationSec! - existingDur).abs() <= 2) {
            return true;
          }
        }
      }
      return false;
    }
    final database = await db;

    // 1. Source + external ID
    final byExt = await database.query(
      'discovered_videos',
      columns: ['id'],
      where: 'source_type = ? AND external_video_id = ?',
      whereArgs: [candidate.sourceType, candidate.externalVideoId],
      limit: 1,
    );
    if (byExt.isNotEmpty) return true;

    // 2. Normalized source URL or media URL
    final byUrl = await database.query(
      'discovered_videos',
      columns: ['id'],
      where: 'normalized_url = ? OR media_url = ?',
      whereArgs: [candidate.normalizedUrl, candidate.mediaUrl],
      limit: 1,
    );
    if (byUrl.isNotEmpty) return true;

    // 3. Caption hash
    if (candidate.captionNormHash != null) {
      final byHash = await database.query(
        'discovered_videos',
        columns: ['id'],
        where: 'caption_norm_hash = ?',
        whereArgs: [candidate.captionNormHash],
        limit: 1,
      );
      if (byHash.isNotEmpty) return true;
    }

    // 4. Normalized media URL & short title + duration match across recent items
    final recent = await database.query(
      'discovered_videos',
      columns: ['title', 'duration_sec', 'media_url'],
      orderBy: 'discovered_at DESC',
      limit: 300,
    );
    for (final r in recent) {
      if (DiscoveryFilters.normalizeUrl(r['media_url'] as String? ?? '') == normMedia) {
        return true;
      }
      if (normTitle.length >= 6 &&
          DiscoveryFilters.normalizeCaption(r['title'] as String? ?? '') == normTitle) {
        final existingDur = r['duration_sec'] as int?;
        if (candidate.durationSec == null ||
            existingDur == null ||
            (candidate.durationSec! - existingDur).abs() <= 2) {
          return true;
        }
      }
    }

    return false;
  }

  Future<bool> insertVideoWithCaption(DiscoveredVideo video, VideoCaption originalCaption) async {
    if (await isDuplicateVideo(video)) return false;
    if (kIsWeb) {
      _webVideos[video.id] = video.toMap();
      _webCaptions[originalCaption.id] = originalCaption.toMap();
      return true;
    }
    final database = await db;
    await database.transaction((txn) async {
      await txn.insert('discovered_videos', video.toMap(), conflictAlgorithm: ConflictAlgorithm.ignore);
      await txn.insert('video_captions', originalCaption.toMap(), conflictAlgorithm: ConflictAlgorithm.ignore);
    });
    return true;
  }

  /// Inserts a curated batch in ONE SQLite transaction (~2ms total).
  Future<int> insertVideosBatchFast(List<({DiscoveredVideo video, VideoCaption caption})> items) async {
    if (items.isEmpty) return 0;
    if (kIsWeb) {
      var count = 0;
      for (final item in items) {
        final duplicate = _webVideos.values.any(
          (r) => r['source_type'] == item.video.sourceType && r['external_video_id'] == item.video.externalVideoId,
        );
        if (!duplicate) {
          _webVideos[item.video.id] = item.video.toMap();
          _webCaptions[item.caption.id] = item.caption.toMap();
          count++;
        }
      }
      return count;
    }
    final database = await db;
    var count = 0;
    await database.transaction((txn) async {
      for (final item in items) {
        final inserted = await txn.insert(
          'discovered_videos',
          item.video.toMap(),
          conflictAlgorithm: ConflictAlgorithm.ignore,
        );
        if (inserted != 0) {
          await txn.insert('video_captions', item.caption.toMap(), conflictAlgorithm: ConflictAlgorithm.ignore);
          count++;
        }
      }
    });
    return count;
  }

  Future<List<DiscoveredVideo>> getVideos({
    bool queueOnly = false,
    String filterStatus = 'all',
    String search = '',
    int limit = 100,
  }) async {
    final onlyCleared = !queueOnly && filterStatus == 'cleared';
    if (kIsWeb) {
      final needle = search.trim().toLowerCase();
      final filtered = _webVideos.values.where((r) {
        final hidden = ((r['is_hidden'] as int?) ?? 0) == 1;
        if (onlyCleared != hidden) return false;
        final st = (r['status'] as String?) ?? 'discovered';
        if (queueOnly && st != 'discovered' && st != 'downloaded') return false;
        if (!queueOnly && filterStatus == 'unprocessed' && st != 'discovered' && st != 'downloaded') return false;
        if (!queueOnly && filterStatus == 'downloaded' && st != 'downloaded') return false;
        if (!queueOnly && filterStatus == 'posted' && st != 'posted' && st != 'skipped') return false;
        if (needle.isNotEmpty) {
          final hay = '${r['title'] ?? ''} ${r['description'] ?? ''} ${r['creator_name'] ?? ''}'.toLowerCase();
          if (!hay.contains(needle)) return false;
        }
        return true;
      }).toList()
        ..sort((a, b) => (b['discovered_at'] as String? ?? '').compareTo(a['discovered_at'] as String? ?? ''));

      return filtered.take(limit).map((row) {
        final id = row['id'] as String;
        final caps = _webCaptions.values
            .where((c) => c['video_id'] == id)
            .map(VideoCaption.fromMap)
            .toList()
          ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
        final dls = _webDownloads.values
            .where((d) => d['video_id'] == id)
            .map(LocalDownload.fromMap)
            .toList()
          ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
        return DiscoveredVideo.fromMap(row, captions: caps, latestDownload: dls.isNotEmpty ? dls.first : null);
      }).toList();
    }
    final database = await db;
    final where = <String>[onlyCleared ? 'is_hidden = 1' : 'is_hidden = 0'];
    final args = <Object?>[];

    if (queueOnly) {
      where.add("status IN ('discovered', 'downloaded')");
    } else if (filterStatus == 'unprocessed') {
      where.add("status IN ('discovered', 'downloaded')");
    } else if (filterStatus == 'downloaded') {
      where.add("status = 'downloaded'");
    } else if (filterStatus == 'posted') {
      where.add("status IN ('posted', 'skipped')");
    }

    if (search.trim().isNotEmpty) {
      where.add('(title LIKE ? OR description LIKE ? OR creator_name LIKE ?)');
      final like = '%${search.trim()}%';
      args.addAll([like, like, like]);
    }

    final rows = await database.query(
      'discovered_videos',
      where: where.join(' AND '),
      whereArgs: args,
      orderBy: 'discovered_at DESC',
      limit: limit,
    );
    if (rows.isEmpty) return [];

    final videoIds = rows.map((r) => r['id'] as String).toList();
    final placeholders = List.filled(videoIds.length, '?').join(',');

    final allCapRows = await database.query(
      'video_captions',
      where: 'video_id IN ($placeholders)',
      whereArgs: videoIds,
      orderBy: 'created_at DESC',
    );
    final capsByVideo = <String, List<VideoCaption>>{};
    for (final c in allCapRows) {
      final vid = c['video_id'] as String;
      (capsByVideo[vid] ??= []).add(VideoCaption.fromMap(c));
    }

    final allDlRows = await database.query(
      'video_downloads',
      where: 'video_id IN ($placeholders)',
      whereArgs: videoIds,
      orderBy: 'created_at DESC',
    );
    final latestDlByVideo = <String, LocalDownload>{};
    for (final d in allDlRows) {
      final vid = d['video_id'] as String;
      latestDlByVideo.putIfAbsent(vid, () => LocalDownload.fromMap(d));
    }

    return rows.map((row) {
      final id = row['id'] as String;
      return DiscoveredVideo.fromMap(
        row,
        captions: capsByVideo[id] ?? const [],
        latestDownload: latestDlByVideo[id],
      );
    }).toList();
  }

  Future<void> updateVideoStatus(String videoId, String status) async {
    if (kIsWeb) {
      final row = _webVideos[videoId];
      if (row != null) row['status'] = status;
      return;
    }
    final database = await db;
    await database.update(
      'discovered_videos',
      {'status': status},
      where: 'id = ?',
      whereArgs: [videoId],
    );
  }

  Future<void> hideVideo(String videoId) async {
    if (kIsWeb) {
      final row = _webVideos[videoId];
      if (row != null) row['is_hidden'] = 1;
      return;
    }
    final database = await db;
    await database.update(
      'discovered_videos',
      {'is_hidden': 1},
      where: 'id = ?',
      whereArgs: [videoId],
    );
  }

  Future<void> unhideVideo(String videoId) async {
    if (kIsWeb) {
      final row = _webVideos[videoId];
      if (row != null) row['is_hidden'] = 0;
      return;
    }
    final database = await db;
    await database.update(
      'discovered_videos',
      {'is_hidden': 0},
      where: 'id = ?',
      whereArgs: [videoId],
    );
  }

  /// Moves currently visible videos into the Cleared archive (`is_hidden = 1`) so
  /// newly discovered batches stay cleanly separated while preserving saved files & duplicate checks.
  /// When `finishedOnly` is true, clears finished clips (downloaded, posted, or skipped).
  Future<int> clearCurrentVideos({bool finishedOnly = false, bool postedOnly = false}) async {
    if (kIsWeb) {
      var changed = 0;
      for (final row in _webVideos.values) {
        if (((row['is_hidden'] as int?) ?? 0) != 0) continue;
        final st = (row['status'] as String?) ?? 'discovered';
        final vid = row['id'] as String;
        final hasDoneDl = _webDownloads.values.any((d) => d['video_id'] == vid && d['status'] == 'completed');
        final matches = finishedOnly
            ? (st == 'downloaded' || st == 'posted' || st == 'skipped' || hasDoneDl)
            : postedOnly
                ? (st == 'posted' || st == 'skipped')
                : true;
        if (matches) {
          row['is_hidden'] = 1;
          changed++;
        }
      }
      return changed;
    }
    final database = await db;
    final whereClause = finishedOnly
        ? "is_hidden = 0 AND (status IN ('downloaded', 'posted', 'skipped') OR id IN (SELECT video_id FROM video_downloads WHERE status = 'completed'))"
        : postedOnly
            ? "is_hidden = 0 AND status IN ('posted', 'skipped')"
            : 'is_hidden = 0';
    return database.update(
      'discovered_videos',
      {'is_hidden': 1},
      where: whereClause,
    );
  }

  Future<void> insertCaption(VideoCaption caption) async {
    if (kIsWeb) {
      _webCaptions[caption.id] = caption.toMap();
      return;
    }
    final database = await db;
    await database.insert('video_captions', caption.toMap(), conflictAlgorithm: ConflictAlgorithm.replace);
  }

  // ==================== Duplicate-Safe Local Downloads ====================

  Future<LocalDownload?> findExistingDownload({required String videoId, required String mediaUrl}) async {
    final normUrl = DiscoveryFilters.normalizeUrl(mediaUrl);
    final Iterable<Map<String, Object?>> rows;
    if (kIsWeb) {
      rows = _webDownloads.values.where((d) {
        final s = d['status'] as String? ?? '';
        return s == 'queued' || s == 'downloading' || s == 'completed';
      });
    } else {
      final database = await db;
      rows = await database.query(
        'video_downloads',
        where: "status IN ('queued', 'downloading', 'completed')",
        orderBy: 'created_at DESC',
        limit: 300,
      );
    }

    for (final row in rows) {
      final dl = LocalDownload.fromMap(row);
      final sameVideo = dl.videoId == videoId;
      final sameUrl = dl.mediaUrl == mediaUrl || DiscoveryFilters.normalizeUrl(dl.mediaUrl) == normUrl;
      if (!sameVideo && !sameUrl) continue;

      if (dl.isActive) return dl;
      if (dl.isCompleted && _isAccessibleMediaLocation(dl.filePath!)) return dl;
    }
    return null;
  }

  Future<LocalDownload?> findCompletedDownloadBySha256(String sha256Hash, String excludeId) async {
    if (kIsWeb) return null;
    final database = await db;
    final rows = await database.query(
      'video_downloads',
      where: "status = 'completed' AND sha256_hash = ? AND id != ? AND file_path IS NOT NULL",
      whereArgs: [sha256Hash, excludeId],
      limit: 1,
    );
    if (rows.isEmpty) return null;
    final dl = LocalDownload.fromMap(rows.first);
    if (dl.filePath != null && _isAccessibleMediaLocation(dl.filePath!)) return dl;
    return null;
  }

  static bool _isAccessibleMediaLocation(String pathOrUri) {
    if (kIsWeb) return true;
    if (pathOrUri.startsWith('content://')) return true;
    return localFileExistsSync(pathOrUri);
  }

  Future<void> upsertDownload(LocalDownload download) async {
    if (kIsWeb) {
      _webDownloads[download.id] = download.toMap();
      return;
    }
    final database = await db;
    await database.insert('video_downloads', download.toMap(), conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<({
    int completedCount,
    int totalBytes,
    int activeCount,
    int visibleCompletedCount,
    int finishedCount,
    int currentCount,
    int clearedCount,
  })> getDownloadStats() async {
    if (kIsWeb) {
      var completedCount = 0;
      var totalBytes = 0;
      var activeCount = 0;
      final completedVideoIds = <String>{};
      for (final d in _webDownloads.values) {
        final s = d['status'] as String? ?? '';
        if (s == 'completed') {
          completedCount++;
          totalBytes += (d['file_size_bytes'] as int?) ?? 0;
          completedVideoIds.add(d['video_id'] as String);
        } else if (s == 'queued' || s == 'downloading') {
          activeCount++;
        }
      }
      var visibleCompletedCount = 0;
      var finishedCount = 0;
      var currentCount = 0;
      var clearedCount = 0;
      for (final v in _webVideos.values) {
        final hidden = ((v['is_hidden'] as int?) ?? 0) == 1;
        if (hidden) {
          clearedCount++;
        } else {
          currentCount++;
          final vid = v['id'] as String;
          final st = v['status'] as String? ?? 'discovered';
          if (completedVideoIds.contains(vid)) visibleCompletedCount++;
          if (st == 'downloaded' || st == 'posted' || st == 'skipped' || completedVideoIds.contains(vid)) {
            finishedCount++;
          }
        }
      }
      return (
        completedCount: completedCount,
        totalBytes: totalBytes,
        activeCount: activeCount,
        visibleCompletedCount: visibleCompletedCount,
        finishedCount: finishedCount,
        currentCount: currentCount,
        clearedCount: clearedCount,
      );
    }
    final database = await db;
    final comp = await database.rawQuery(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(file_size_bytes), 0) AS bytes FROM video_downloads WHERE status = 'completed'",
    );
    final visComp = await database.rawQuery(
      "SELECT COUNT(DISTINCT d.video_id) AS cnt FROM video_downloads d "
      "JOIN discovered_videos v ON v.id = d.video_id "
      "WHERE d.status = 'completed' AND v.is_hidden = 0",
    );
    final fin = await database.rawQuery(
      "SELECT COUNT(*) AS cnt FROM discovered_videos "
      "WHERE is_hidden = 0 AND (status IN ('downloaded', 'posted', 'skipped') "
      "OR id IN (SELECT video_id FROM video_downloads WHERE status = 'completed'))",
    );
    final act = await database.rawQuery(
      "SELECT COUNT(*) AS cnt FROM video_downloads WHERE status IN ('queued', 'downloading')",
    );
    final cur = await database.rawQuery(
      'SELECT COUNT(*) AS cnt FROM discovered_videos WHERE is_hidden = 0',
    );
    final clr = await database.rawQuery(
      'SELECT COUNT(*) AS cnt FROM discovered_videos WHERE is_hidden = 1',
    );
    return (
      completedCount: (comp.first['cnt'] as int?) ?? 0,
      totalBytes: (comp.first['bytes'] as int?) ?? 0,
      activeCount: (act.first['cnt'] as int?) ?? 0,
      visibleCompletedCount: (visComp.first['cnt'] as int?) ?? 0,
      finishedCount: (fin.first['cnt'] as int?) ?? 0,
      currentCount: (cur.first['cnt'] as int?) ?? 0,
      clearedCount: (clr.first['cnt'] as int?) ?? 0,
    );
  }

  // ==================== RSS Video Feeds ====================

  Future<List<RssFeedSource>> getRssSources() async {
    if (kIsWeb) {
      return _webRssSources.values.map(RssFeedSource.fromMap).toList();
    }
    final database = await db;
    final rows = await database.query('rss_sources', orderBy: 'created_at DESC');
    return rows.map(RssFeedSource.fromMap).toList();
  }

  Future<void> addRssSource(RssFeedSource source) async {
    if (kIsWeb) {
      _webRssSources[source.id] = source.toMap();
      return;
    }
    final database = await db;
    await database.insert('rss_sources', source.toMap(), conflictAlgorithm: ConflictAlgorithm.replace);
  }

  Future<void> deleteRssSource(String id) async {
    if (kIsWeb) {
      _webRssSources.remove(id);
      return;
    }
    final database = await db;
    await database.delete('rss_sources', where: 'id = ?', whereArgs: [id]);
  }
}
