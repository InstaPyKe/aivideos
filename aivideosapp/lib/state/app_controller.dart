import 'dart:convert';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';
import '../data/local_database.dart';
import '../models/video_models.dart';
import '../services/discovery_filters.dart';
import '../services/download_manager.dart';
import '../services/link_seed_service.dart';
import '../services/open_discovery_service.dart';

class AppController extends ChangeNotifier {
  static const String defaultLocalhostUrl = 'http://127.0.0.1:8787';

  final LocalDatabase database;
  final OpenDiscoveryService discoveryService;
  late final PhoneDownloadManager downloadManager;

  List<DiscoveredVideo> queue = [];
  List<DiscoveredVideo> allVideos = [];
  List<RssFeedSource> rssSources = [];

  int currentQueueIndex = 0;
  bool isDiscovering = false;
  String? discoveryStatusText;
  String? lastDiscoveryWarning;
  int batchSize = DiscoveryFilters.defaultBatchSize; // 20 (>= 15 per discovery)

  int completedDownloads = 0;
  int visibleCompletedDownloads = 0;
  int finishedVideoCount = 0;
  int currentVideoCount = 0;
  int clearedVideoCount = 0;
  int totalDownloadedBytes = 0;
  int activeDownloads = 0;

  LinkSeedContext? lastSeedContext;
  String localServerUrl = defaultLocalhostUrl;
  bool useLocalServer = true;
  bool lastSyncUsedLocalhost = false;
  String feedFilter = 'all';
  String feedSearch = '';
  int activeTabIndex = 0;
  final Map<String, double> activeDownloadSpeedBps = {};

  AppController({
    LocalDatabase? database,
    OpenDiscoveryService? discoveryService,
  })  : database = database ?? LocalDatabase(),
        discoveryService = discoveryService ?? OpenDiscoveryService() {
    downloadManager = PhoneDownloadManager(
      database: this.database,
      onUpdate: () {
        refreshLists();
      },
      onProgress: _handleDownloadProgress,
    );
  }

  void _handleDownloadProgress(
    String videoId,
    int bytesDownloaded,
    int totalBytes,
    int pct,
    double bytesPerSec,
  ) {
    activeDownloadSpeedBps[videoId] = bytesPerSec;
    var changed = false;
    for (var i = 0; i < queue.length; i++) {
      final v = queue[i];
      if (v.id == videoId && v.latestDownload != null) {
        queue[i] = v.copyWith(
          latestDownload: v.latestDownload!.copyWith(
            status: 'downloading',
            bytesDownloaded: bytesDownloaded,
            fileSizeBytes: totalBytes,
            progressPct: pct,
          ),
        );
        changed = true;
      }
    }
    for (var i = 0; i < allVideos.length; i++) {
      final v = allVideos[i];
      if (v.id == videoId && v.latestDownload != null) {
        allVideos[i] = v.copyWith(
          latestDownload: v.latestDownload!.copyWith(
            status: 'downloading',
            bytesDownloaded: bytesDownloaded,
            fileSizeBytes: totalBytes,
            progressPct: pct,
          ),
        );
        changed = true;
      }
    }
    if (changed) notifyListeners();
  }

  String formatSpeedForVideo(String videoId) {
    final bps = activeDownloadSpeedBps[videoId] ?? 0;
    if (bps <= 0) return '';
    if (bps >= 1048576) return '${(bps / 1048576).toStringAsFixed(1)} MB/s';
    return '${(bps / 1024).toStringAsFixed(0)} KB/s';
  }

  DiscoveredVideo? get currentVideo =>
      (currentQueueIndex >= 0 && currentQueueIndex < queue.length) ? queue[currentQueueIndex] : null;

  bool get hasFinishedBatchReadyToClear => finishedVideoCount > 0 && activeDownloads == 0;

  bool get hasAnySeenHistory => currentVideoCount > 0 || clearedVideoCount > 0;

  String get localStoragePath => downloadManager.displayStoragePath;

  Future<void> initialize() async {
    await downloadManager.getLocalStorageDir();
    final prefs = await database.getSettingMap('mobile_prefs', {
      'batchSize': DiscoveryFilters.defaultBatchSize,
      'localServerUrl': defaultLocalhostUrl,
      'useLocalServer': true,
    });
    final storedBatch = (prefs['batchSize'] as num?)?.toInt() ?? DiscoveryFilters.defaultBatchSize;
    batchSize = storedBatch.clamp(DiscoveryFilters.minDiscoveryYield, DiscoveryFilters.maxBatchSize);
    final storedUrl = (prefs['localServerUrl'] as String? ?? defaultLocalhostUrl).trim();
    localServerUrl = storedUrl.isEmpty ? defaultLocalhostUrl : storedUrl;
    useLocalServer = prefs['useLocalServer'] as bool? ?? true;
    await refreshLists();
  }

  Future<void> setBatchSize(int size) async {
    final next = size.clamp(DiscoveryFilters.minDiscoveryYield, DiscoveryFilters.maxBatchSize);
    if (next == batchSize) return;
    batchSize = next;
    await database.saveSettingMap('mobile_prefs', {
      'batchSize': batchSize,
      'localServerUrl': localServerUrl,
      'useLocalServer': useLocalServer,
    });
    notifyListeners();
  }

  Future<void> saveLocalServerSettings({required String url, required bool enabled}) async {
    final cleanUrl = url.trim().isEmpty ? defaultLocalhostUrl : url.trim();
    localServerUrl = cleanUrl;
    useLocalServer = enabled;
    await database.saveSettingMap('mobile_prefs', {
      'batchSize': batchSize,
      'localServerUrl': localServerUrl,
      'useLocalServer': useLocalServer,
    });
    notifyListeners();
  }

  Future<void> refreshLists({String? focusVideoId}) async {
    queue = await database.getVideos(queueOnly: true, limit: 200);
    allVideos = await database.getVideos(
      queueOnly: false,
      filterStatus: feedFilter,
      search: feedSearch,
      limit: 200,
    );
    rssSources = await database.getRssSources();
    final stats = await database.getDownloadStats();
    completedDownloads = stats.completedCount;
    visibleCompletedDownloads = stats.visibleCompletedCount;
    finishedVideoCount = stats.finishedCount;
    currentVideoCount = stats.currentCount;
    clearedVideoCount = stats.clearedCount;
    totalDownloadedBytes = stats.totalBytes;
    activeDownloads = stats.activeCount;
    if (activeDownloads == 0 && activeDownloadSpeedBps.isNotEmpty) {
      activeDownloadSpeedBps.clear();
    }

    if (focusVideoId != null) {
      final idx = queue.indexWhere((v) => v.id == focusVideoId);
      if (idx >= 0) currentQueueIndex = idx;
    } else if (currentQueueIndex >= queue.length) {
      currentQueueIndex = queue.isEmpty ? 0 : queue.length - 1;
    }

    notifyListeners();
  }

  void setTab(int idx) {
    activeTabIndex = idx;
    notifyListeners();
  }

  void openVideoInQueue(String videoId) {
    final idx = queue.indexWhere((v) => v.id == videoId);
    if (idx >= 0) {
      currentQueueIndex = idx;
    } else {
      final fromAll = allVideos.where((v) => v.id == videoId).toList();
      if (fromAll.isNotEmpty) {
        queue = [fromAll.first, ...queue];
        currentQueueIndex = 0;
      }
    }
    activeTabIndex = 0;
    notifyListeners();
  }

  void nextVideo() {
    if (currentQueueIndex < queue.length - 1) {
      currentQueueIndex++;
      notifyListeners();
    }
  }

  void previousVideo() {
    if (currentQueueIndex > 0) {
      currentQueueIndex--;
      notifyListeners();
    }
  }

  void clearSeedContext() {
    lastSeedContext = null;
    notifyListeners();
  }

  void clearWarning() {
    lastDiscoveryWarning = null;
    notifyListeners();
  }

  Future<void> setFeedFilter(String filter) async {
    feedFilter = filter;
    await refreshLists();
  }

  Future<void> setFeedSearch(String search) async {
    feedSearch = search;
    await refreshLists();
  }

  /// Parallel 15–20+ video comedy discovery WITHOUT auto-downloading:
  /// - Discovers clean 10s–40s vertical EU/US comedy videos ready to preview and choose
  /// - Pre-filters all previously discovered IDs so zero duplicates are returned
  /// - Keeps scanning extra waves/pages automatically until >= 15 new clips are found (target 20)
  /// - Users tap Download only on the specific clips they want to save locally
  Future<DiscoveryResult> discoverVideos({String rawInput = '', bool discoverMore = false}) async {
    if (isDiscovering) {
      return const DiscoveryResult(
        discoveredCount: 0,
        duplicateCount: 0,
        autoQueuedDownloads: 0,
        discoveredVideoIds: [],
      );
    }

    isDiscovering = true;
    lastDiscoveryWarning = null;
    discoveryStatusText = 'Fast parallel fetch starting…';
    notifyListeners();

    try {
      // Load cursor, deduplication fingerprints, and optional Pexels/Pixabay keys in parallel (~5ms)
      final setupFuture = Future.wait([
        database.getSettingMap('discovery_cursor', {
          'topicIndex': 0,
          'archivePage': 1,
          'wikimediaOffset': 0,
        }),
        database.getKnownFingerprints(),
        discoveryService.getPexelsKey(),
        discoveryService.getPixabayKey(),
      ]);

      final setup = await setupFuture;
      final cursor = setup[0] as Map<String, dynamic>;
      final fp = setup[1] as ({Set<String> externalIds, Set<String> normalizedUrls, Set<String> captionHashes});
      final pexelsKey = setup[2] as String;
      final pixabayKey = setup[3] as String;

      final knownExternalIds = Set<String>.from(fp.externalIds);
      final knownUrls = Set<String>.from(fp.normalizedUrls);
      final knownHashes = Set<String>.from(fp.captionHashes);

      final startTopicIdx = ((cursor['topicIndex'] as num?)?.toInt() ?? 0) % DiscoveryFilters.comedyTopics.length;
      final baseArchivePage = discoverMore ? (((cursor['archivePage'] as num?)?.toInt() ?? 1).clamp(1, 12)) : 1;
      final baseWikiOffset = discoverMore ? (((cursor['wikimediaOffset'] as num?)?.toInt() ?? 0).clamp(0, 400)) : 0;

      LinkSeedContext? seed;
      final queries = <String>[];

      final parsedLink = LinkSeedService.parseInput(rawInput);
      var userCaptionQuery = '';
      if (parsedLink.hasLink && parsedLink.seedUrl != null) {
        discoveryStatusText = 'Extracting TikTok / social link captions…';
        notifyListeners();
        seed = await LinkSeedService.resolveSeed(
          parsedLink.seedUrl!,
          userNotes: parsedLink.userNotes,
        );
        lastSeedContext = seed;
        userCaptionQuery = [seed.title, parsedLink.userNotes, seed.relatedQueries.join(' ')].whereType<String>().join(' ');
        queries.addAll(seed.relatedQueries);
      } else if (rawInput.trim().isNotEmpty) {
        lastSeedContext = null;
        userCaptionQuery = rawInput.trim();
        final captionQueries = LinkSeedService.extractRelatedQueries(userCaptionQuery);
        queries.add(userCaptionQuery);
        for (final cq in captionQueries) {
          if (!queries.contains(cq)) queries.add(cq);
        }
      } else {
        userCaptionQuery = '#funny';
      }

      for (var step = 0; step < DiscoveryFilters.comedyTopics.length && queries.length < 10; step++) {
        final t = DiscoveryFilters.comedyTopics[(startTopicIdx + step) % DiscoveryFilters.comedyTopics.length];
        if (!queries.contains(t)) queries.add(t);
      }

      var discoveredCount = 0;
      var duplicateCount = 0;
      var anySourceSucceeded = false;
      final sourceErrors = <String>[];
      final newVideoIds = <String>[];
      lastSyncUsedLocalhost = false;

      Future<void> ingestBatch(SourceFetchResult res) async {
        if (res.ok) {
          anySourceSucceeded = true;
        } else if (res.error != null && res.error!.isNotEmpty) {
          if (!sourceErrors.contains(res.error!)) sourceErrors.add(res.error!);
        }

        final toInsert = <({DiscoveredVideo video, VideoCaption caption})>[];
        for (final v in res.videos) {
          if (discoveredCount + toInsert.length >= batchSize) break;
          if (knownExternalIds.contains(v.externalVideoId) ||
              knownUrls.contains(v.normalizedUrl) ||
              (v.captionNormHash != null && knownHashes.contains(v.captionNormHash))) {
            duplicateCount++;
            continue;
          }
          knownExternalIds.add(v.externalVideoId);
          knownUrls.add(v.normalizedUrl);
          if (v.captionNormHash != null) knownHashes.add(v.captionNormHash!);

          final caption = VideoCaption(
            id: 'cap_${DateTime.now().microsecondsSinceEpoch}_${v.id.substring(0, 6)}',
            videoId: v.id,
            sourceType: 'original',
            content: v.description.isNotEmpty ? v.description : v.title,
            hashtags: DiscoveryFilters.extractHashtags(v.description),
            createdAt: v.discoveredAt,
          );
          toInsert.add((video: v, caption: caption));
          newVideoIds.add(v.id);
        }

        if (toInsert.isNotEmpty) {
          discoveredCount += await database.insertVideosBatchFast(toInsert);
          discoveryStatusText = 'Synced $discoveredCount / $batchSize comedy shorts — tap Download on clips you want…';
          await refreshLists(focusVideoId: newVideoIds.first);
        }
      }

      // 0. Try Localhost / Wi-Fi LAN Backend Server first if enabled (auto-detects PC IP on mobile Wi-Fi!)
      if (useLocalServer) {
        discoveryStatusText = 'Finding local / Wi-Fi sync server…';
        notifyListeners();
        final resolvedUrl = await discoveryService.findWorkingLocalServerUrl(localServerUrl);
        if (resolvedUrl != null) {
          if (resolvedUrl != localServerUrl) {
            await saveLocalServerSettings(url: resolvedUrl, enabled: true);
          }
          discoveryStatusText = 'Syncing via server ($resolvedUrl)…';
          notifyListeners();
          final localRes = await discoveryService.syncFromLocalhostServer(
            baseUrl: resolvedUrl,
            query: rawInput,
            discoverMore: discoverMore,
            maxResults: batchSize,
          );
          if (localRes.ok) {
            lastSyncUsedLocalhost = true;
            await ingestBatch(localRes);
          }
        }
      }

      // 1. Any custom RSS feeds in parallel with open social APIs
      final activeFeeds = rssSources.where((s) => s.isActive).toList();
      final feedTaskFutures = activeFeeds
          .map((s) => discoveryService.fetchRssFeed(s).then(ingestBatch))
          .toList();

      // 2. Pure natural social API bursts (Archive.org addeddate desc + Wikimedia + Pexels + Pixabay)
      final discoverStartedAt = DateTime.now();
      final maxBursts = batchSize >= 50 ? 4 : 3;
      for (var burst = 0; burst < maxBursts; burst++) {
        if (discoveredCount >= batchSize) break;
        if (burst > 0 && DateTime.now().difference(discoverStartedAt).inSeconds >= 35) break;

        final startIdx = burst * 3;
        if (startIdx >= queries.length) break;
        final burstTopics = queries.sublist(startIdx, (startIdx + 3).clamp(0, queries.length));
        final needed = batchSize - discoveredCount;
        final burstPage = baseArchivePage + burst;
        final burstOffset = baseWikiOffset + (burst * 50);

        discoveryStatusText = discoveredCount > 0
            ? 'Synced $discoveredCount / $batchSize shorts · fetching more…'
            : 'Fast natural social fetch (target $batchSize · ${burstTopics.take(2).join(' & ')})…';
        notifyListeners();

        final burstTasks = <Future<void>>[
          if (burst == 0) ...feedTaskFutures,
          discoveryService
              .discoverArchiveMultiTopic(
                topics: burstTopics,
                userCaptionQuery: userCaptionQuery,
                maxResults: needed,
                page: burstPage,
                excludeExternalIds: knownExternalIds,
              )
              .then(ingestBatch),
          discoveryService
              .discoverFromWikimedia(
                query: burstTopics.first,
                maxResults: needed,
                offset: burstOffset,
                excludeExternalIds: knownExternalIds,
              )
              .then(ingestBatch),
          if (pexelsKey.isNotEmpty)
            discoveryService
                .discoverFromPexels(
                  query: userCaptionQuery.isNotEmpty ? userCaptionQuery : burstTopics.first,
                  apiKey: pexelsKey,
                  page: burstPage,
                  maxResults: needed,
                  excludeExternalIds: knownExternalIds,
                )
                .then(ingestBatch),
          if (pixabayKey.isNotEmpty)
            discoveryService
                .discoverFromPixabay(
                  query: userCaptionQuery.isNotEmpty ? userCaptionQuery : burstTopics.first,
                  apiKey: pixabayKey,
                  page: burstPage,
                  maxResults: needed,
                  excludeExternalIds: knownExternalIds,
                )
                .then(ingestBatch),
        ];

        await Future.wait(burstTasks);
      }

      // Advance persistent cursor so next "Discover More" gets brand-new videos
      await database.saveSettingMap('discovery_cursor', {
        'topicIndex': (startTopicIdx + 3) % DiscoveryFilters.comedyTopics.length,
        'archivePage': baseArchivePage >= 10 ? 1 : baseArchivePage + 1,
        'wikimediaOffset': baseWikiOffset >= 350 ? 0 : baseWikiOffset + 50,
      });

      String? warning;
      if (discoveredCount == 0 && !anySourceSucceeded && sourceErrors.isNotEmpty) {
        warning = 'Could not reach discovery servers (${sourceErrors.first}). Start local backend or check internet and tap Discover again.';
      } else if (discoveredCount == 0 && duplicateCount > 0) {
        warning = 'All matching clips on this page were already discovered ($duplicateCount duplicates skipped). Tap Discover More for the next page.';
      } else if (discoveredCount == 0) {
        warning = 'No new 10s–40s vertical comedy clips matched that search. Try tapping Discover More or a broader comedy tag.';
      }
      lastDiscoveryWarning = warning;

      await refreshLists(focusVideoId: newVideoIds.isNotEmpty ? newVideoIds.first : null);
      return DiscoveryResult(
        discoveredCount: discoveredCount,
        duplicateCount: duplicateCount,
        autoQueuedDownloads: 0,
        discoveredVideoIds: newVideoIds,
        seedContext: seed,
        warning: warning,
      );
    } catch (err) {
      final msg = 'Discovery error: $err';
      lastDiscoveryWarning = msg;
      return DiscoveryResult(
        discoveredCount: 0,
        duplicateCount: 0,
        autoQueuedDownloads: 0,
        discoveredVideoIds: const [],
        warning: msg,
      );
    } finally {
      isDiscovering = false;
      discoveryStatusText = null;
      notifyListeners();
    }
  }

  /// Imports a direct MP4/WebM/MOV video URL into Queue (user chooses when to download).
  Future<({bool ok, String message})> importDirectUrl({
    required String url,
    String title = '',
    String caption = '',
  }) async {
    final cleanUrl = url.trim();
    final uri = Uri.tryParse(cleanUrl);
    if (uri == null || (!uri.isScheme('http') && !uri.isScheme('https'))) {
      return (ok: false, message: 'Please enter a valid http:// or https:// direct video URL.');
    }

    final nowIso = DateTime.now().toUtc().toIso8601String();
    final extId = sha256.convert(utf8.encode(cleanUrl)).toString().substring(0, 24);
    final fileName = uri.pathSegments.isNotEmpty ? uri.pathSegments.last : 'Direct Video';
    final cleanTitle = title.trim().isNotEmpty ? title.trim() : fileName;
    final cleanCaption = caption.trim().isNotEmpty ? caption.trim() : cleanTitle;

    final video = DiscoveredVideo(
      id: 'vid_${extId.substring(0, 14)}',
      sourceType: 'direct_url',
      sourceName: uri.host,
      externalVideoId: extId,
      sourceUrl: cleanUrl,
      normalizedUrl: DiscoveryFilters.normalizeUrl(cleanUrl),
      mediaUrl: cleanUrl,
      title: cleanTitle,
      description: cleanCaption,
      creatorName: uri.host,
      licenseName: 'Direct URL',
      regionTag: 'Direct',
      captionNormHash: DiscoveryFilters.computeCaptionHash('$cleanTitle $cleanCaption'),
      discoveredAt: nowIso,
    );

    final origCap = VideoCaption(
      id: 'cap_${DateTime.now().microsecondsSinceEpoch}',
      videoId: video.id,
      sourceType: 'original',
      content: cleanCaption,
      hashtags: DiscoveryFilters.extractHashtags(cleanCaption),
      createdAt: nowIso,
    );

    final inserted = await database.insertVideoWithCaption(video, origCap);
    if (!inserted) {
      return (ok: false, message: 'Duplicate prevented — this video is already in your library.');
    }

    await refreshLists(focusVideoId: video.id);
    activeTabIndex = 0;
    notifyListeners();
    return (ok: true, message: 'Added to Queue! Tap Download whenever you want to save it to phone storage.');
  }

  Future<({bool reused, LocalDownload download})> downloadVideo(DiscoveredVideo video) async {
    final res = await downloadManager.enqueueDownload(video);
    await refreshLists();
    return res;
  }

  Future<void> cancelDownload(LocalDownload dl) async {
    await downloadManager.cancelDownload(dl);
    await refreshLists();
  }

  Future<void> copyCaption(String text) async {
    await Clipboard.setData(ClipboardData(text: text));
    await HapticFeedback.lightImpact();
  }

  /// Opens the native Android / iPhone Share Sheet with the downloaded video file + caption!
  Future<({bool ok, String message})> shareForRepost(DiscoveredVideo video, String captionText) async {
    final dl = video.latestDownload;
    if (dl != null && dl.isCompleted) {
      final sharePath = await downloadManager.resolveShareableFilePath(dl);
      if (sharePath != null) {
        await Share.shareXFiles([XFile(sharePath)], text: captionText);
        return (ok: true, message: 'Opened share sheet.');
      }
    }
    await Share.share('$captionText\n\n${video.sourceUrl}');
    return (ok: true, message: 'Shared link & caption.');
  }

  Future<void> markVideoStatus(String videoId, String status) async {
    await database.updateVideoStatus(videoId, status);
    await refreshLists();
  }

  /// Clears finished (downloaded, posted, or skipped) OR all current videos into Cleared archive (`is_hidden = 1`),
  /// preserving saved files in phone storage and duplicate-prevention fingerprints so "Discover More" brings new clips.
  Future<int> clearCurrentVideos({bool finishedOnly = false}) async {
    final cleared = await database.clearCurrentVideos(finishedOnly: finishedOnly);
    currentQueueIndex = 0;
    if (feedFilter == 'cleared' && !finishedOnly) {
      feedFilter = 'all';
    }
    await refreshLists();
    return cleared;
  }

  Future<void> restoreVideo(String videoId) async {
    await database.unhideVideo(videoId);
    await refreshLists();
  }

  Future<void> addRssFeed(String name, String url) async {
    final src = RssFeedSource(
      id: 'rss_${DateTime.now().microsecondsSinceEpoch}',
      name: name.trim(),
      url: url.trim(),
      createdAt: DateTime.now().toUtc().toIso8601String(),
    );
    await database.addRssSource(src);
    await refreshLists();
  }

  Future<void> removeRssFeed(String id) async {
    await database.deleteRssSource(id);
    await refreshLists();
  }
}
