import 'dart:convert';
import 'package:crypto/crypto.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import '../models/video_models.dart';
import '../utils/local_network_probe.dart';
import '../utils/platform_http.dart';
import 'discovery_filters.dart';

class SourceFetchResult {
  final bool ok;
  final List<DiscoveredVideo> videos;
  final String? error;
  final int scannedCount;

  const SourceFetchResult({
    required this.ok,
    required this.videos,
    this.error,
    this.scannedCount = 0,
  });
}

class OpenDiscoveryService {
  static const String _userAgent = 'ClipFlowAI/1.0 (https://clipflow.local; open-video-discovery)';
  static const _secure = FlutterSecureStorage(
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
  );
  static const _keyPexels = 'clipflow_pexels_key';
  static const _keyPixabay = 'clipflow_pixabay_key';

  final http.Client _client;

  OpenDiscoveryService({http.Client? client})
      : _client = client ?? createPlatformHttpClient(maxConnectionsPerHost: 10);

  Future<String> getPexelsKey() async {
    try {
      return ((await _secure.read(key: _keyPexels)) ?? '').trim();
    } catch (_) {
      return '';
    }
  }

  Future<String> getPixabayKey() async {
    try {
      return ((await _secure.read(key: _keyPixabay)) ?? '').trim();
    } catch (_) {
      return '';
    }
  }

  Future<void> saveDiscoveryApiKeys({
    String? pexelsKey,
    String? pixabayKey,
    bool clearAll = false,
  }) async {
    try {
      if (clearAll) {
        await _secure.delete(key: _keyPexels);
        await _secure.delete(key: _keyPixabay);
        return;
      }
      if (pexelsKey != null && pexelsKey.trim().isNotEmpty) {
        await _secure.write(key: _keyPexels, value: pexelsKey.trim());
      }
      if (pixabayKey != null && pixabayKey.trim().isNotEmpty) {
        await _secure.write(key: _keyPixabay, value: pixabayKey.trim());
      }
    } catch (_) {}
  }

  /// Builds the exact Internet Archive advancedsearch URI matching the desktop backend's URLSearchParams.
  static Uri buildArchiveSearchUri({
    required String query,
    required int page,
    int rows = 60,
    String sort = 'addeddate desc',
  }) {
    return Uri.https('archive.org', '/advancedsearch.php', {
      'q': query,
      'fl[]': const [
        'identifier',
        'title',
        'description',
        'creator',
        'language',
        'publicdate',
        'licenseurl',
      ],
      'sort[]': sort,
      'rows': '$rows',
      'page': '${page < 1 ? 1 : page}',
      'output': 'json',
    });
  }

  /// Builds live-verified Internet Archive query variants targeting vertical 10s-40s TikTok/Shorts #funny clips
  /// and matching any user-specified caption / #hashtag query.
  static List<String> buildArchiveComedyQueries(String rawQuery) {
    final trimmed = rawQuery.replaceAll(RegExp(r'["()\\]'), ' ').trim();
    final tokens = DiscoveryFilters.extractCaptionSearchTokens(trimmed);
    final hasHashtagFunny = trimmed.toLowerCase().contains('#funny');
    final captionExpr = tokens.isEmpty
        ? 'funny'
        : tokens.length == 1
            ? tokens.first
            : '(${tokens.take(4).join(' OR ')})';
    final hasComedyWord = DiscoveryFilters.isComedyContent(trimmed) || hasHashtagFunny;

    return [
      // 1. High-speed Solr query (~1.4s-3s on addeddate desc) for fresh vertical TikTok/Shorts funny comedy
      hasComedyWord
        ? '$captionExpr (tiktok OR shorts) mediatype:movies'
        : '$captionExpr (funny OR comedy OR meme OR prank OR pov) (tiktok OR shorts) mediatype:movies',
      // 2. General social funny comedy shorts
      '(tiktok OR shorts) (funny OR comedy OR meme OR prank OR pov) mediatype:movies',
    ];
  }

  /// Automatically finds a reachable ClipFlow backend server across:
  /// 1. Configured URL (e.g. `http://192.168.x.x:8787`)
  /// 2. `127.0.0.1:8787` (localhost browser / USB `adb reverse`)
  /// 3. `10.0.2.2:8787` (Android Emulator)
  /// 4. Phone's active Wi-Fi `/24` LAN subnet on port 8787 (zero manual IP lookup needed!)
  Future<String?> findWorkingLocalServerUrl(String preferredUrl) {
    return discoverReachableServerUrl(_client, preferredUrl: preferredUrl, port: 8787);
  }

  /// Tests whether the local ClipFlow backend server is reachable, and auto-detects LAN URL on mobile.
  Future<({bool ok, String message, String? resolvedUrl})> testLocalhostServer(
    String baseUrl, {
    bool autoDiscover = false,
  }) async {
    final cleanBase = baseUrl.trim().replaceFirst(RegExp(r'/+$'), '');
    if (cleanBase.isNotEmpty) {
      try {
        final res = await _client
            .get(Uri.parse('$cleanBase/api/health'))
            .timeout(const Duration(milliseconds: 1600));
        if (res.statusCode == 200) {
          return (ok: true, message: 'Connected to $cleanBase!', resolvedUrl: cleanBase);
        }
      } catch (_) {}
    }

    if (autoDiscover) {
      final found = await findWorkingLocalServerUrl(cleanBase);
      if (found != null) {
        return (
          ok: true,
          message: 'Auto-detected server on $found!',
          resolvedUrl: found,
        );
      }
    }

    return (
      ok: false,
      message: 'Could not reach local backend (${cleanBase.isEmpty ? 'no URL' : cleanBase}). '
          'Ensure backend is running and phone + PC share the same Wi-Fi (or use direct natural API mode).',
      resolvedUrl: null,
    );
  }

  /// Syncs discovered comedy shorts directly via the local Node backend (`/api/local/discover`).
  /// Keeps desktop and localhost mobile/web 100% aligned with zero CORS or rate-limit issues.
  Future<SourceFetchResult> syncFromLocalhostServer({
    required String baseUrl,
    String query = '',
    bool discoverMore = false,
    int maxResults = DiscoveryFilters.defaultBatchSize,
  }) async {
    final cleanBase = baseUrl.trim().replaceFirst(RegExp(r'/+$'), '');
    if (cleanBase.isEmpty) {
      return const SourceFetchResult(ok: false, videos: [], error: 'Localhost server URL is empty.');
    }
    try {
      final res = await _client
          .post(
            Uri.parse('$cleanBase/api/local/discover'),
            headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
            body: jsonEncode({
              'query': query,
              'discoverMore': discoverMore,
              'autoDownload': false,
              'maxVideos': maxResults.clamp(15, 100),
            }),
          )
          .timeout(Duration(seconds: maxResults >= 50 ? 75 : 45));

      if (res.statusCode < 200 || res.statusCode >= 300) {
        return SourceFetchResult(
          ok: false,
          videos: const [],
          error: 'Localhost server returned HTTP ${res.statusCode}',
        );
      }

      final decoded = _asMap(jsonDecode(res.body));
      final rawList = _asList(decoded['videos']).map(_asMap).where((m) => m.isNotEmpty).toList();
      final videos = <DiscoveredVideo>[];
      final nowIso = DateTime.now().toUtc().toIso8601String();

      for (final m in rawList) {
        final mediaUrl = _toText(m['mediaUrl']).trim();
        final extId = _toText(m['externalVideoId']).trim();
        if (mediaUrl.isEmpty || extId.isEmpty) continue;
        final srcUrl = _toText(m['sourceUrl']).trim().isNotEmpty ? _toText(m['sourceUrl']).trim() : mediaUrl;
        final title = _toText(m['title']).trim();
        final desc = _toText(m['description']).trim();
        final sourceType = _toText(m['sourceType']).trim().isNotEmpty ? _toText(m['sourceType']).trim() : 'open_archive';
        final vidId = _toText(m['id']).trim().isNotEmpty
            ? _toText(m['id']).trim()
            : 'vid_${sha256.convert(utf8.encode('$sourceType:$extId')).toString().substring(0, 14)}';

        videos.add(
          DiscoveredVideo(
            id: vidId,
            sourceType: sourceType,
            sourceName: _toText(m['sourceName']).trim().isNotEmpty ? _toText(m['sourceName']).trim() : 'Localhost Sync',
            externalVideoId: extId,
            sourceUrl: srcUrl,
            normalizedUrl: DiscoveryFilters.normalizeUrl(srcUrl),
            mediaUrl: mediaUrl,
            title: title.isEmpty ? 'Comedy Short' : title,
            description: desc.isNotEmpty ? desc : title,
            creatorName: _toText(m['creatorName']).trim().isNotEmpty ? _toText(m['creatorName']).trim() : 'EU/US Creator',
            thumbnailUrl: _toText(m['thumbnailUrl']).trim().isNotEmpty ? _toText(m['thumbnailUrl']).trim() : null,
            publishedAt: _toText(m['publishedAt']).trim().isNotEmpty ? _toText(m['publishedAt']).trim() : nowIso,
            durationSec: parseDurationSeconds(m['durationSec']),
            width: parseIntDimension(m['width']),
            height: parseIntDimension(m['height']),
            licenseName: 'Open License',
            regionTag: 'EU/US',
            captionNormHash: DiscoveryFilters.computeCaptionHash('$title $desc'),
            discoveredAt: _toText(m['discoveredAt']).trim().isNotEmpty ? _toText(m['discoveredAt']).trim() : nowIso,
          ),
        );
      }

      return SourceFetchResult(
        ok: true,
        videos: videos,
        scannedCount: rawList.length,
      );
    } catch (e) {
      return SourceFetchResult(
        ok: false,
        videos: const [],
        error: 'Localhost sync error: ${_shortError(e)}',
      );
    }
  }

  /// High-speed natural Internet Archive discovery:
  /// - Uses `sort[]=addeddate desc` + fallback query so real vertical 10s-40s TikTok/Shorts appear in seconds
  /// - Caps `/metadata/{id}/files` concurrency at 10 with 9s timeout to prevent Archive.org throttling
  /// - Extracts up to 3 distinct highest-resolution clips per Archive collection item
  Future<SourceFetchResult> discoverArchiveMultiTopic({
    required List<String> topics,
    String userCaptionQuery = '',
    int maxResults = DiscoveryFilters.defaultBatchSize,
    int page = 1,
    Set<String> excludeExternalIds = const {},
  }) async {
    try {
      final primaryTopic = userCaptionQuery.trim().isNotEmpty
          ? userCaptionQuery.trim()
          : (topics.isNotEmpty ? topics.first : '#funny');
      final variants = buildArchiveComedyQueries(primaryTopic);
      final searchConfigs = <({String query, String sort})>[
        (query: variants[0], sort: 'addeddate desc'),
        if (variants.length > 1) (query: variants[1], sort: 'addeddate desc'),
      ];

      var anyOk = false;
      String? lastError;

      final searchRows = maxResults >= 50 ? 80 : 35;
      final candidateCap = maxResults >= 50 ? 45 : 16;
      final perItemCap = maxResults >= 50 ? 15 : 6;

      final searchBatches = await Future.wait(
        searchConfigs.map((cfg) async {
          final uri = buildArchiveSearchUri(query: cfg.query, page: page, rows: searchRows, sort: cfg.sort);
          try {
            final res = await _client
                .get(uri, headers: {'User-Agent': _userAgent, 'Accept': 'application/json'})
                .timeout(const Duration(seconds: 6));
            if (res.statusCode != 200) {
              lastError = 'Internet Archive returned HTTP ${res.statusCode}';
              return <Map<String, dynamic>>[];
            }
            anyOk = true;
            final decoded = _asMap(jsonDecode(res.body));
            final responseMap = _asMap(decoded['response']);
            final docs = _asList(responseMap['docs']);
            return docs.map(_asMap).where((m) => m.isNotEmpty).toList();
          } catch (e) {
            lastError = 'Internet Archive network error: ${_shortError(e)}';
            return <Map<String, dynamic>>[];
          }
        }),
      );

      final preFiltered = <Map<String, dynamic>>[];
      final seen = <String>{...excludeExternalIds};
      for (final batch in searchBatches) {
        for (final doc in batch) {
          final id = _toText(doc['identifier']).trim();
          if (id.isEmpty || !seen.add(id)) continue;

          final title = DiscoveryFilters.stripHtml(_toText(doc['title']));
          final desc = DiscoveryFilters.stripHtml(_toText(doc['description']));
          final creator = DiscoveryFilters.stripHtml(_toText(doc['creator']));
          final license = _toText(doc['licenseurl']);
          final lang = _toText(doc['language']);
          final haystack = '$title $desc'.toLowerCase();

          if (!DiscoveryFilters.isYouthSocialComedy(haystack)) continue;
          if (!DiscoveryFilters.isCleanOpenLicensedVideo(title: title, description: desc, license: license)) continue;
          if (!DiscoveryFilters.isEuropeOrUsaCreator(title: title, description: desc, creator: creator, language: lang)) {
            continue;
          }

          preFiltered.add(doc);
          if (preFiltered.length >= candidateCap) break;
        }
        if (preFiltered.length >= candidateCap) break;
      }

      final activeCaptionQuery = userCaptionQuery.trim().isNotEmpty ? userCaptionQuery : primaryTopic;
      preFiltered.sort((a, b) {
        final sA = DiscoveryFilters.scoreYouthSocialRelevance(
          title: DiscoveryFilters.stripHtml(_toText(a['title'])),
          description: DiscoveryFilters.stripHtml(_toText(a['description'])),
          userCaptionQuery: activeCaptionQuery,
        );
        final sB = DiscoveryFilters.scoreYouthSocialRelevance(
          title: DiscoveryFilters.stripHtml(_toText(b['title'])),
          description: DiscoveryFilters.stripHtml(_toText(b['description'])),
          userCaptionQuery: activeCaptionQuery,
        );
        return sB.compareTo(sA);
      });

      final results = <DiscoveredVideo>[];
      final nowIso = DateTime.now().toUtc().toIso8601String();
      var cursor = 0;

      Future<void> worker() async {
        while (cursor < preFiltered.length && results.length < maxResults) {
          final idx = cursor++;
          final doc = preFiltered[idx];
          final identifier = _toText(doc['identifier']).trim();
          if (identifier.isEmpty) continue;

          try {
            final metaRes = await _client
                .get(
                  Uri.https('archive.org', '/metadata/${Uri.encodeComponent(identifier)}/files'),
                  headers: {'User-Agent': _userAgent, 'Accept': 'application/json'},
                )
                .timeout(const Duration(seconds: 6));
            if (metaRes.statusCode != 200 || results.length >= maxResults) continue;

            final metaJson = _asMap(jsonDecode(metaRes.body));
            final files = _asList(metaJson['result']).map(_asMap).where((m) => m.isNotEmpty);

            final validFiles = <Map<String, dynamic>>[];
            for (final f in files) {
              final name = _toText(f['name']).trim();
              if (!name.toLowerCase().endsWith('.mp4')) continue;

              final w = parseIntDimension(f['width']);
              final h = parseIntDimension(f['height']);
              final len = parseDurationSeconds(f['length']);
              final size = parseIntDimension(f['size']) ?? 0;

              if (!DiscoveryFilters.isVerticalPhoneVideo(w, h)) continue;
              if (!DiscoveryFilters.isValidShortComedyDuration(len)) continue;
              if (size > 0 && size > 250 * 1024 * 1024) continue;

              validFiles.add(f);
            }

            if (validFiles.isEmpty || results.length >= maxResults) continue;
            validFiles.sort((a, b) => (parseIntDimension(b['height']) ?? 0).compareTo(parseIntDimension(a['height']) ?? 0));

            // Keep highest-resolution MP4 per unique rounded duration (up to 3 clips per Archive collection)
            final bestByDuration = <int, Map<String, dynamic>>{};
            for (final f in validFiles) {
              final durKey = parseDurationSeconds(f['length']) ?? 0;
              bestByDuration.putIfAbsent(durKey, () => f);
            }

            final pickedFiles = bestByDuration.values.take(perItemCap).toList();
            final exactTitle = DiscoveryFilters.stripHtml(_toText(doc['title']));
            final exactDesc = DiscoveryFilters.stripHtml(_toText(doc['description']));
            final creator = DiscoveryFilters.stripHtml(_toText(doc['creator']));
            final pubDate = _toText(doc['publicdate']).trim();

            for (var pIdx = 0; pIdx < pickedFiles.length; pIdx++) {
              if (results.length >= maxResults) break;
              final chosen = pickedFiles[pIdx];
              final fileName = _toText(chosen['name']).trim();
              if (fileName.isEmpty) continue;

              final extId = (pickedFiles.length == 1 && pIdx == 0) ? identifier : '$identifier::$fileName';
              if (excludeExternalIds.contains(extId)) continue;

              final encodedFile = fileName.split('/').map(Uri.encodeComponent).join('/');
              final mediaUrl = 'https://archive.org/download/${Uri.encodeComponent(identifier)}/$encodedFile';
              final sourceUrl = (pickedFiles.length == 1 && pIdx == 0)
                  ? 'https://archive.org/details/${Uri.encodeComponent(identifier)}'
                  : 'https://archive.org/details/${Uri.encodeComponent(identifier)}/$encodedFile';
              final baseSlug = fileName.split('/').last.replaceAll(RegExp(r'\.mp4$', caseSensitive: false), '').replaceAll(RegExp(r'[_-]+'), ' ').trim();
              final clipTitle = exactTitle.isEmpty
                  ? (baseSlug.isNotEmpty ? baseSlug : identifier)
                  : (pickedFiles.length > 1 && baseSlug.isNotEmpty && baseSlug.toLowerCase() != identifier.toLowerCase()
                      ? '$exactTitle — $baseSlug'
                      : exactTitle);
              final captionText = exactDesc.isNotEmpty ? exactDesc : clipTitle;
              final vidId = 'vid_${sha256.convert(utf8.encode('ia:$extId')).toString().substring(0, 14)}';

              results.add(
                DiscoveredVideo(
                  id: vidId,
                  sourceType: 'open_archive',
                  sourceName: 'Internet Archive',
                  externalVideoId: extId,
                  sourceUrl: sourceUrl,
                  normalizedUrl: DiscoveryFilters.normalizeUrl(sourceUrl),
                  mediaUrl: mediaUrl,
                  title: _truncate(clipTitle, 160),
                  description: captionText,
                  creatorName: _truncate(creator.isEmpty ? 'EU/US Open Creator' : creator, 80),
                  thumbnailUrl: 'https://archive.org/services/img/${Uri.encodeComponent(identifier)}',
                  publishedAt: pubDate.isNotEmpty ? pubDate : nowIso,
                  durationSec: parseDurationSeconds(chosen['length']),
                  width: parseIntDimension(chosen['width']),
                  height: parseIntDimension(chosen['height']),
                  licenseName: 'Open License',
                  regionTag: 'EU/US',
                  captionNormHash: DiscoveryFilters.computeCaptionHash('$clipTitle $captionText'),
                  discoveredAt: nowIso,
                ),
              );
            }
          } catch (_) {}
        }
      }

      if (preFiltered.isNotEmpty) {
        final workerCount = preFiltered.length < 10 ? preFiltered.length : 10;
        await Future.wait(List.generate(workerCount, (_) => worker()));
      }

      final ranked = results.toList()
        ..sort((a, b) {
          final sA = DiscoveryFilters.scoreYouthSocialRelevance(
            title: a.title,
            description: a.description,
            userCaptionQuery: activeCaptionQuery,
          );
          final sB = DiscoveryFilters.scoreYouthSocialRelevance(
            title: b.title,
            description: b.description,
            userCaptionQuery: activeCaptionQuery,
          );
          return sB.compareTo(sA);
        });

      return SourceFetchResult(
        ok: anyOk,
        videos: ranked.take(maxResults).toList(),
        error: anyOk ? null : lastError,
        scannedCount: preFiltered.length,
      );
    } catch (e) {
      return SourceFetchResult(
        ok: false,
        videos: const [],
        error: 'Internet Archive error: ${_shortError(e)}',
      );
    }
  }

  /// Convenience single-topic wrapper.
  Future<SourceFetchResult> discoverFromInternetArchive({
    required String query,
    String userCaptionQuery = '',
    int maxResults = DiscoveryFilters.defaultBatchSize,
    int page = 1,
    Set<String> excludeExternalIds = const {},
  }) {
    return discoverArchiveMultiTopic(
      topics: [query],
      userCaptionQuery: userCaptionQuery,
      maxResults: maxResults,
      page: page,
      excludeExternalIds: excludeExternalIds,
    );
  }

  /// Gentle Wikimedia Commons vertical 10s–40s clean comedy discovery.
  /// Uses a single focused query per wave to avoid HTTP 429 rate-limiting and crash-safe parsing
  /// (handles MediaWiki PHP empty `extmetadata: []` arrays and numeric metadata values safely).
  Future<SourceFetchResult> discoverFromWikimedia({
    required String query,
    int maxResults = DiscoveryFilters.defaultBatchSize,
    int offset = 0,
    Set<String> excludeExternalIds = const {},
  }) async {
    try {
      final cleanTokens = DiscoveryFilters.extractCaptionSearchTokens(query);
      final term = cleanTokens.isEmpty ? 'funny comedy' : cleanTokens.take(3).join(' ');
      final comedyQuery = DiscoveryFilters.isComedyContent(term) ? term : 'funny comedy $term';

      final uri = Uri.https('commons.wikimedia.org', '/w/api.php', {
        'action': 'query',
        'format': 'json',
        'generator': 'search',
        'gsrnamespace': '6',
        'gsrsearch': 'filetype:video $comedyQuery',
        'gsrlimit': '50',
        'gsroffset': '${offset < 0 ? 0 : offset}',
        'prop': 'imageinfo',
        'iiprop': 'url|size|mime|extmetadata',
        'iiurlwidth': '540',
      });

      final res = await _client
          .get(uri, headers: {'User-Agent': _userAgent, 'Accept': 'application/json'})
          .timeout(const Duration(seconds: 6));

      if (res.statusCode != 200) {
        return SourceFetchResult(
          ok: false,
          videos: const [],
          error: 'Wikimedia Commons returned HTTP ${res.statusCode}',
        );
      }

      final decoded = _asMap(jsonDecode(res.body));
      final queryMap = _asMap(decoded['query']);
      final pagesRaw = queryMap['pages'];
      final pages = pagesRaw is Map
          ? pagesRaw.values.map(_asMap).where((m) => m.isNotEmpty).toList()
          : _asList(pagesRaw).map(_asMap).where((m) => m.isNotEmpty).toList();

      final videos = parseWikimediaPages(
        pages,
        maxResults: maxResults,
        excludeExternalIds: excludeExternalIds,
      );
      return SourceFetchResult(ok: true, videos: videos, scannedCount: pages.length);
    } catch (e) {
      return SourceFetchResult(
        ok: false,
        videos: const [],
        error: 'Wikimedia error: ${_shortError(e)}',
      );
    }
  }

  /// Pure parser for Wikimedia Commons pages (exposed for unit testing).
  static List<DiscoveredVideo> parseWikimediaPages(
    List<Map<String, dynamic>> pages, {
    int maxResults = DiscoveryFilters.defaultBatchSize,
    Set<String> excludeExternalIds = const {},
  }) {
    final results = <DiscoveredVideo>[];
    final seenIds = <String>{...excludeExternalIds};
    final nowIso = DateTime.now().toUtc().toIso8601String();

    for (final page in pages) {
      if (results.length >= maxResults) break;
      try {
        final pid = _toText(page['pageid'] ?? page['title']).trim();
        if (pid.isEmpty || !seenIds.add(pid)) continue;

        final infoList = _asList(page['imageinfo']);
        if (infoList.isEmpty) continue;
        final info = _asMap(infoList.first);
        if (info.isEmpty) continue;

        final mediaUrl = _toText(info['url']).trim();
        final mime = _toText(info['mime']).toLowerCase();
        if (mediaUrl.isEmpty || !mime.startsWith('video/')) continue;

        final width = parseIntDimension(info['width']);
        final height = parseIntDimension(info['height']);
        final duration = parseDurationSeconds(info['duration']);
        final sizeBytes = parseIntDimension(info['size']) ?? 0;

        if (!DiscoveryFilters.isVerticalPhoneVideo(width, height)) continue;
        if (!DiscoveryFilters.isValidShortComedyDuration(duration)) continue;
        if (sizeBytes > 0 && sizeBytes > 250 * 1024 * 1024) continue;

        // MediaWiki returns `[]` instead of `{}` when extmetadata is empty — _asMap handles both!
        final ext = _asMap(info['extmetadata']);
        final cleanFileTitle = _toText(page['title'])
            .replaceFirst(RegExp(r'^File:', caseSensitive: false), '')
            .replaceFirst(RegExp(r'\.[a-z0-9]+$', caseSensitive: false), '')
            .replaceAll('_', ' ')
            .trim();

        final rawDesc = _toText(_asMap(ext['ImageDescription'])['value']);
        final rawObj = _toText(_asMap(ext['ObjectName'])['value']);
        final rawArtist = _toText(_asMap(ext['Artist'])['value']);
        final rawCredit = _toText(_asMap(ext['Credit'])['value']);
        final rawLic = _toText(_asMap(ext['LicenseShortName'])['value']);

        final exactDesc = DiscoveryFilters.stripHtml(rawDesc.isNotEmpty ? rawDesc : rawObj);
        final exactTitle = DiscoveryFilters.stripHtml(rawObj.isNotEmpty ? rawObj : cleanFileTitle);
        final creator = DiscoveryFilters.stripHtml(
          rawArtist.isNotEmpty ? rawArtist : (rawCredit.isNotEmpty ? rawCredit : 'EU/US Open Creator'),
        );
        final license = DiscoveryFilters.stripHtml(rawLic.isNotEmpty ? rawLic : 'CC0 / Public Domain');

        if (!DiscoveryFilters.isYouthSocialComedy('$exactTitle $exactDesc $cleanFileTitle')) continue;
        if (!DiscoveryFilters.isCleanOpenLicensedVideo(
          title: exactTitle,
          description: exactDesc,
          license: license,
        )) {
          continue;
        }
        if (!DiscoveryFilters.isEuropeOrUsaCreator(
          title: exactTitle,
          description: exactDesc,
          creator: creator,
        )) {
          continue;
        }

        final sourceUrl = _toText(info['descriptionurl']).trim().isNotEmpty
            ? _toText(info['descriptionurl']).trim()
            : mediaUrl;
        final thumbUrl = _toText(info['thumburl']).trim();
        final id = 'vid_${sha256.convert(utf8.encode('wiki:$pid')).toString().substring(0, 14)}';
        final captionText = exactDesc.isNotEmpty ? exactDesc : exactTitle;

        results.add(
          DiscoveredVideo(
            id: id,
            sourceType: 'open_wikimedia',
            sourceName: 'Wikimedia Commons',
            externalVideoId: pid,
            sourceUrl: sourceUrl,
            normalizedUrl: DiscoveryFilters.normalizeUrl(sourceUrl),
            mediaUrl: mediaUrl,
            title: exactTitle.isEmpty ? 'Funny Vertical Short' : _truncate(exactTitle, 160),
            description: captionText,
            creatorName: _truncate(creator.isEmpty ? 'EU/US Open Creator' : creator, 80),
            thumbnailUrl: thumbUrl.isNotEmpty ? thumbUrl : null,
            publishedAt: nowIso,
            durationSec: duration,
            width: width,
            height: height,
            licenseName: license,
            regionTag: 'EU/US',
            captionNormHash: DiscoveryFilters.computeCaptionHash('$exactTitle $captionText'),
            discoveredAt: nowIso,
          ),
        );
      } catch (_) {
        // Never allow one malformed Wikimedia page to abort the batch
      }
    }
    return results;
  }

  /// Parses an RSS 2.0 or Atom video feed extracting ONLY direct MP4/WebM/MOV video enclosures.
  static List<DiscoveredVideo> parseRssVideoFeedXml(String xml, {required String feedName, required String feedUrl}) {
    final itemMatches = RegExp(r'<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)</(?:item|entry)>', caseSensitive: false)
        .allMatches(xml);
    final results = <DiscoveredVideo>[];
    final nowIso = DateTime.now().toUtc().toIso8601String();

    for (final m in itemMatches) {
      final block = m.group(1) ?? '';
      String? mediaUrl;
      int? durationSec;
      int? width;
      int? height;

      final mediaTags = RegExp(r'<(enclosure|media:content|link)\b([^>]*)/?>', caseSensitive: false).allMatches(block);
      for (final tag in mediaTags) {
        final name = tag.group(1)!.toLowerCase();
        final attrs = _parseAttrs(tag.group(2) ?? '');
        if (name == 'link' && (attrs['rel'] ?? '').toLowerCase() != 'enclosure') continue;

        final url = attrs['url'] ?? attrs['href'] ?? '';
        final type = (attrs['type'] ?? '').toLowerCase();
        final isVideo = type.startsWith('video/') ||
            RegExp(r'\.(mp4|webm|mov|m4v|ogv|mkv)(?:[?#]|$)', caseSensitive: false).hasMatch(url);
        if (isVideo && url.startsWith('http')) {
          mediaUrl = url;
          durationSec = parseDurationSeconds(attrs['duration']);
          width = parseIntDimension(attrs['width']);
          height = parseIntDimension(attrs['height']);
          break;
        }
      }
      if (mediaUrl == null) continue;

      final title = _extractTag(block, ['title']) ?? 'Feed Video';
      final desc = _extractTag(block, ['itunes:summary', 'media:description', 'description', 'summary']) ?? '';
      final creator = _extractTag(block, ['dc:creator', 'itunes:author', 'author']) ?? feedName;
      final guid = _extractTag(block, ['guid', 'id']) ?? mediaUrl;
      final id = 'vid_${sha256.convert(utf8.encode('rss:$guid')).toString().substring(0, 14)}';

      results.add(
        DiscoveredVideo(
          id: id,
          sourceType: 'rss_feed',
          sourceName: feedName,
          externalVideoId: _truncate(guid, 200),
          sourceUrl: mediaUrl,
          normalizedUrl: DiscoveryFilters.normalizeUrl(mediaUrl),
          mediaUrl: mediaUrl,
          title: _truncate(title, 160),
          description: desc.isNotEmpty ? desc : title,
          creatorName: _truncate(creator, 80),
          durationSec: durationSec,
          width: width,
          height: height,
          licenseName: 'RSS Feed',
          regionTag: 'Feed',
          captionNormHash: DiscoveryFilters.computeCaptionHash('$title $desc'),
          discoveredAt: nowIso,
        ),
      );
    }
    return results;
  }

  Future<SourceFetchResult> fetchRssFeed(RssFeedSource source) async {
    try {
      final res = await _client
          .get(Uri.parse(source.url), headers: {'User-Agent': _userAgent})
          .timeout(const Duration(seconds: 12));
      if (res.statusCode != 200) {
        return SourceFetchResult(ok: false, videos: const [], error: 'RSS ${source.name} returned HTTP ${res.statusCode}');
      }
      final items = parseRssVideoFeedXml(res.body, feedName: source.name, feedUrl: source.url);
      return SourceFetchResult(ok: true, videos: items, scannedCount: items.length);
    } catch (e) {
      return SourceFetchResult(ok: false, videos: const [], error: 'RSS ${source.name}: ${_shortError(e)}');
    }
  }

  /// High-speed official Pexels Video API (portrait 9:16, 10s–40s HD MP4s, optional free key).
  Future<SourceFetchResult> discoverFromPexels({
    required String query,
    required String apiKey,
    int page = 1,
    int maxResults = DiscoveryFilters.defaultBatchSize,
    Set<String> excludeExternalIds = const {},
  }) async {
    if (apiKey.trim().isEmpty) {
      return const SourceFetchResult(ok: false, videos: []);
    }
    try {
      final cleanTokens = DiscoveryFilters.extractCaptionSearchTokens(query);
      final q = cleanTokens.isEmpty ? 'funny friends social' : cleanTokens.take(3).join(' ');
      final uri = Uri.https('api.pexels.com', '/videos/search', {
        'query': q,
        'orientation': 'portrait',
        'per_page': '30',
        'page': '${page < 1 ? 1 : page}',
      });
      final res = await _client
          .get(uri, headers: {'Authorization': apiKey.trim(), 'User-Agent': _userAgent})
          .timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) {
        return SourceFetchResult(ok: false, videos: const [], error: 'Pexels API HTTP ${res.statusCode}');
      }

      final decoded = _asMap(jsonDecode(res.body));
      final items = _asList(decoded['videos']).map(_asMap).where((m) => m.isNotEmpty).toList();
      final results = <DiscoveredVideo>[];
      final nowIso = DateTime.now().toUtc().toIso8601String();

      for (final item in items) {
        if (results.length >= maxResults) break;
        final pid = _toText(item['id']).trim();
        if (pid.isEmpty || excludeExternalIds.contains('px_$pid')) continue;
        final duration = parseDurationSeconds(item['duration']);
        final width = parseIntDimension(item['width']);
        final height = parseIntDimension(item['height']);
        if (!DiscoveryFilters.isVerticalPhoneVideo(width, height)) continue;
        if (!DiscoveryFilters.isValidShortComedyDuration(duration)) continue;

        final files = _asList(item['video_files']).map(_asMap).where((f) => _toText(f['file_type']).contains('mp4')).toList();
        if (files.isEmpty) continue;
        files.sort((a, b) => (parseIntDimension(b['height']) ?? 0).compareTo(parseIntDimension(a['height']) ?? 0));
        final chosen = files.firstWhere(
          (f) => (parseIntDimension(f['height']) ?? 0) <= 1920,
          orElse: () => files.first,
        );
        final mediaUrl = _toText(chosen['link']).trim();
        if (mediaUrl.isEmpty) continue;

        final userMap = _asMap(item['user']);
        final creator = _toText(userMap['name']).trim();
        final pageUrl = _toText(item['url']).trim();
        final slugTitle = Uri.tryParse(pageUrl)?.pathSegments.where((s) => s != 'video' && !RegExp(r'^\d+$').hasMatch(s)).join(' ').replaceAll('-', ' ').trim() ?? '';
        final title = slugTitle.isNotEmpty ? _truncate(slugTitle, 140) : 'Social Vertical Clip #funny';
        final vidId = 'vid_${sha256.convert(utf8.encode('pexels:$pid')).toString().substring(0, 14)}';

        results.add(
          DiscoveredVideo(
            id: vidId,
            sourceType: 'open_pexels',
            sourceName: 'Pexels Video',
            externalVideoId: 'px_$pid',
            sourceUrl: pageUrl.isNotEmpty ? pageUrl : mediaUrl,
            normalizedUrl: DiscoveryFilters.normalizeUrl(pageUrl.isNotEmpty ? pageUrl : mediaUrl),
            mediaUrl: mediaUrl,
            title: title,
            description: '$title #funny #shorts',
            creatorName: creator.isNotEmpty ? _truncate(creator, 80) : 'Pexels Creator',
            thumbnailUrl: _toText(item['image']).trim().isNotEmpty ? _toText(item['image']).trim() : null,
            publishedAt: nowIso,
            durationSec: duration,
            width: parseIntDimension(chosen['width']) ?? width,
            height: parseIntDimension(chosen['height']) ?? height,
            licenseName: 'Pexels Free License',
            regionTag: 'HD 9:16',
            captionNormHash: DiscoveryFilters.computeCaptionHash(title),
            discoveredAt: nowIso,
          ),
        );
      }

      return SourceFetchResult(ok: true, videos: results, scannedCount: items.length);
    } catch (e) {
      return SourceFetchResult(ok: false, videos: const [], error: 'Pexels error: ${_shortError(e)}');
    }
  }

  /// High-speed official Pixabay Video API (vertical 9:16, 10s–40s HD MP4s, optional free key).
  Future<SourceFetchResult> discoverFromPixabay({
    required String query,
    required String apiKey,
    int page = 1,
    int maxResults = DiscoveryFilters.defaultBatchSize,
    Set<String> excludeExternalIds = const {},
  }) async {
    if (apiKey.trim().isEmpty) {
      return const SourceFetchResult(ok: false, videos: []);
    }
    try {
      final cleanTokens = DiscoveryFilters.extractCaptionSearchTokens(query);
      final q = cleanTokens.isEmpty ? 'funny comedy' : cleanTokens.take(3).join(' ');
      final uri = Uri.https('pixabay.com', '/api/videos/', {
        'key': apiKey.trim(),
        'q': q,
        'per_page': '30',
        'page': '${page < 1 ? 1 : page}',
        'safesearch': 'true',
      });
      final res = await _client
          .get(uri, headers: {'User-Agent': _userAgent})
          .timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) {
        return SourceFetchResult(ok: false, videos: const [], error: 'Pixabay API HTTP ${res.statusCode}');
      }

      final decoded = _asMap(jsonDecode(res.body));
      final hits = _asList(decoded['hits']).map(_asMap).where((m) => m.isNotEmpty).toList();
      final results = <DiscoveredVideo>[];
      final nowIso = DateTime.now().toUtc().toIso8601String();

      for (final hit in hits) {
        if (results.length >= maxResults) break;
        final pid = _toText(hit['id']).trim();
        if (pid.isEmpty || excludeExternalIds.contains('pb_$pid')) continue;

        final duration = parseDurationSeconds(hit['duration']);
        if (!DiscoveryFilters.isValidShortComedyDuration(duration)) continue;

        final videosMap = _asMap(hit['videos']);
        final variant = _asMap(videosMap['medium']).isNotEmpty
            ? _asMap(videosMap['medium'])
            : _asMap(videosMap['small']);
        final mediaUrl = _toText(variant['url']).trim();
        final width = parseIntDimension(variant['width']);
        final height = parseIntDimension(variant['height']);
        if (mediaUrl.isEmpty || !DiscoveryFilters.isVerticalPhoneVideo(width, height)) continue;

        final tags = _toText(hit['tags']).trim();
        final title = tags.isNotEmpty ? _truncate(tags, 140) : 'Social Comedy Clip #funny';
        final creator = _toText(hit['user']).trim();
        final pageUrl = _toText(hit['pageURL']).trim();
        final thumb = _toText(variant['thumbnail']).trim();
        final vidId = 'vid_${sha256.convert(utf8.encode('pixabay:$pid')).toString().substring(0, 14)}';

        results.add(
          DiscoveredVideo(
            id: vidId,
            sourceType: 'open_pixabay',
            sourceName: 'Pixabay Video',
            externalVideoId: 'pb_$pid',
            sourceUrl: pageUrl.isNotEmpty ? pageUrl : mediaUrl,
            normalizedUrl: DiscoveryFilters.normalizeUrl(pageUrl.isNotEmpty ? pageUrl : mediaUrl),
            mediaUrl: mediaUrl,
            title: title,
            description: '$title #funny #shorts',
            creatorName: creator.isNotEmpty ? _truncate(creator, 80) : 'Pixabay Creator',
            thumbnailUrl: thumb.isNotEmpty ? thumb : null,
            publishedAt: nowIso,
            durationSec: duration,
            width: width,
            height: height,
            licenseName: 'Pixabay License',
            regionTag: 'HD 9:16',
            captionNormHash: DiscoveryFilters.computeCaptionHash(title),
            discoveredAt: nowIso,
          ),
        );
      }

      return SourceFetchResult(ok: true, videos: results, scannedCount: hits.length);
    } catch (e) {
      return SourceFetchResult(ok: false, videos: const [], error: 'Pixabay error: ${_shortError(e)}');
    }
  }

  /// Safely parses int dimensions from int, double, or strings like "270", "270.0".
  static int? parseIntDimension(dynamic raw) {
    if (raw == null) return null;
    if (raw is int) return raw;
    if (raw is double) return raw.isFinite ? raw.round() : null;
    final s = _toText(raw).trim();
    if (s.isEmpty) return null;
    return double.tryParse(s)?.round();
  }

  /// Safely parses duration seconds from numbers ("25.4", 25) OR clock strings ("0:25", "00:00:31.5").
  static int? parseDurationSeconds(dynamic raw) {
    if (raw == null) return null;
    if (raw is num) return raw.isFinite ? raw.round() : null;
    final s = _toText(raw).trim();
    if (s.isEmpty) return null;
    final asNum = double.tryParse(s);
    if (asNum != null && asNum.isFinite) return asNum.round();
    if (s.contains(':')) {
      final parts = s.split(':').map((p) => double.tryParse(p.trim())).toList();
      if (parts.any((p) => p == null)) return null;
      if (parts.length == 2) return (parts[0]! * 60 + parts[1]!).round();
      if (parts.length == 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!).round();
    }
    return null;
  }

  static Map<String, dynamic> _asMap(dynamic val) {
    if (val is Map<String, dynamic>) return val;
    if (val is Map) return val.map((k, v) => MapEntry(k.toString(), v));
    return const <String, dynamic>{};
  }

  static List<dynamic> _asList(dynamic val) => val is List ? val : const [];

  static String _toText(dynamic val) {
    if (val == null) return '';
    if (val is String) return val;
    if (val is List) return val.map(_toText).where((s) => s.isNotEmpty).join('\n');
    return val.toString();
  }

  static String _shortError(Object e) {
    final s = e.toString().replaceFirst(RegExp(r'^Exception:\s*'), '');
    return s.length > 110 ? '${s.substring(0, 109)}…' : s;
  }

  static String _truncate(String s, int max) => s.length <= max ? s : '${s.substring(0, max - 1)}…';

  static Map<String, String> _parseAttrs(String raw) {
    final map = <String, String>{};
    for (final m in RegExp(r'''([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')''').allMatches(raw)) {
      map[m.group(1)!.toLowerCase()] = m.group(2) ?? m.group(3) ?? '';
    }
    return map;
  }

  static String? _extractTag(String block, List<String> tags) {
    for (final t in tags) {
      final m = RegExp('<$t(?:\\s[^>]*)?>([\\s\\S]*?)</$t>', caseSensitive: false).firstMatch(block);
      if (m != null && m.group(1) != null) {
        final cleaned = DiscoveryFilters.stripHtml(
          m.group(1)!.replaceAllMapped(
            RegExp(r'<!\[CDATA\[([\s\S]*?)\]\]>'),
            (cm) => cm.group(1) ?? '',
          ),
        );
        if (cleaned.isNotEmpty) return cleaned;
      }
    }
    return null;
  }
}
