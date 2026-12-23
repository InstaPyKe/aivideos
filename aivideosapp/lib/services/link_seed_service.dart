import 'dart:convert';
import 'package:http/http.dart' as http;
import '../models/video_models.dart';
import 'discovery_filters.dart';

class ParsedLinkInput {
  final bool hasLink;
  final String? seedUrl;
  final String userNotes;

  const ParsedLinkInput({
    required this.hasLink,
    this.seedUrl,
    required this.userNotes,
  });
}

class LinkSeedService {
  static const String _userAgent = 'ClipFlowAI-Mobile/1.0 (Open Video Discovery)';

  static final List<RegExp> _ignoredPromoPatterns = [
    RegExp(r'tiktok\.com/tiktoklite/?$', caseSensitive: false),
    RegExp(r'tiktok\.com/download', caseSensitive: false),
    RegExp(r'play\.google\.com', caseSensitive: false),
    RegExp(r'apps\.apple\.com', caseSensitive: false),
    RegExp(r'onelink\.me', caseSensitive: false),
  ];

  static final List<RegExp> _boilerplatePhrases = [
    RegExp(r'this post is shared via tiktok lite\.?', caseSensitive: false),
    RegExp(r'download tiktok lite to enjoy more posts:?', caseSensitive: false),
    RegExp(r'check out this video on tiktok\.?', caseSensitive: false),
    RegExp(r'shared via [a-z0-9\s]+\.?', caseSensitive: false),
    RegExp(r'watch more on [a-z0-9\s]+\.?', caseSensitive: false),
  ];

  static final RegExp _genericLoginOrChallengeWallRe = RegExp(
    r'^(?:tiktok(?:\s*-\s*make your day)?|log\s*in|login|sign\s*in|instagram|facebook|x|just a moment|verify you are human|captcha|access denied)$',
    caseSensitive: false,
  );

  static const Set<String> _stopwords = {
    'the', 'and', 'for', 'that', 'this', 'with', 'from', 'your', 'have', 'more', 'about',
    'what', 'when', 'where', 'which', 'their', 'there', 'here', 'just', 'like', 'into',
    'over', 'after', 'before', 'been', 'being', 'were', 'will', 'would', 'could', 'should',
    'video', 'videos', 'post', 'posts', 'clip', 'clips', 'watch', 'share', 'shared',
    'tiktok', 'lite', 'youtube', 'shorts', 'reels', 'instagram', 'facebook', 'twitter',
    'fyp', 'foryou', 'foryoupage', 'viral', 'trending', 'explore', 'follow', 'subscribe',
    'download', 'enjoy', 'official', 'original', 'sound', 'http', 'https', 'www', 'com',
  };

  /// Extracts the primary shared video URL and strips boilerplate promotional share text.
  static ParsedLinkInput parseInput(String rawInput) {
    final input = rawInput.trim();
    if (input.isEmpty) {
      return const ParsedLinkInput(hasLink: false, userNotes: '');
    }

    final matches = RegExp(r'https?://[^\s<>()]+', caseSensitive: false).allMatches(input).toList();
    final urls = matches
        .map((m) => m.group(0)!.replaceFirst(RegExp(r'''[.,!?;:'")]+$'''), ''))
        .toList();

    String? seedUrl;
    for (final u in urls) {
      if (!_ignoredPromoPatterns.any((re) => re.hasMatch(u))) {
        seedUrl = u;
        break;
      }
    }
    seedUrl ??= urls.isNotEmpty ? urls.first : null;

    var residual = input;
    for (final m in matches) {
      residual = residual.replaceAll(m.group(0)!, ' ');
    }
    for (final bp in _boilerplatePhrases) {
      residual = residual.replaceAll(bp, ' ');
    }
    residual = residual.replaceAll(RegExp(r'\s+'), ' ').trim();

    return ParsedLinkInput(hasLink: seedUrl != null, seedUrl: seedUrl, userNotes: residual);
  }

  /// Resolves a public TikTok / YouTube / Vimeo share link fast via parallel redirects,
  /// official public oEmbed APIs, JSON-LD VideoObject, and OpenGraph `<meta>` tags
  /// (never bypassing login/CAPTCHA gates).
  static Future<LinkSeedContext> resolveSeed(
    String rawUrl, {
    String userNotes = '',
    http.Client? client,
  }) async {
    final httpClient = client ?? http.Client();
    final ownsClient = client == null;
    try {
      var canonicalUrl = rawUrl;
      var title = '';
      var description = '';
      var authorName = '';
      var platform = _detectPlatform(canonicalUrl);

      final isShortLink = RegExp(
        r'(?:vm\.tiktok\.com|vt\.tiktok\.com|youtu\.be|t\.co|fb\.watch|bit\.ly)',
        caseSensitive: false,
      ).hasMatch(canonicalUrl);

      // Helper to fetch official public oEmbed JSON quickly
      Future<({String title, String author})?> fetchOembed(String url) async {
        final oembedUrl = _buildOembedUrl(url);
        if (oembedUrl == null) return null;
        try {
          final res = await httpClient
              .get(Uri.parse(oembedUrl), headers: {'User-Agent': _userAgent, 'Accept': 'application/json'})
              .timeout(const Duration(seconds: 6));
          if (res.statusCode == 200) {
            final decoded = jsonDecode(res.body);
            if (decoded is Map) {
              return (
                title: (decoded['title']?.toString() ?? '').trim(),
                author: (decoded['author_name']?.toString() ?? '').trim(),
              );
            }
          }
        } catch (_) {}
        return null;
      }

      // Helper to follow redirect + inspect bounded public OpenGraph + JSON-LD metadata
      Future<void> inspectPublicMeta(String url) async {
        try {
          final req = http.Request('GET', Uri.parse(url))
            ..headers['User-Agent'] = _userAgent
            ..headers['Accept'] = 'text/html,*/*;q=0.8'
            ..followRedirects = true
            ..maxRedirects = 5;
          final streamed = await httpClient.send(req).timeout(const Duration(seconds: 6));
          final resolved = streamed.request?.url.toString();
          if (resolved != null && resolved.startsWith('http')) {
            canonicalUrl = resolved;
            platform = _detectPlatform(canonicalUrl);
          }
          final ct = (streamed.headers['content-type'] ?? '').toLowerCase();
          if (streamed.statusCode == 200 && ct.contains('text/html')) {
            final html = await _readBoundedHtml(streamed);
            final ogTitle = _extractMetaContent(html, const ['og:title', 'twitter:title']);
            final ogDesc = _extractMetaContent(html, const ['og:description', 'twitter:description', 'description']);
            final ldMeta = extractJsonLdVideoMeta(html);

            if (ogTitle.isNotEmpty) title = ogTitle;
            if (ldMeta.name.isNotEmpty && title.isEmpty) title = ldMeta.name;
            description = [ogDesc, ldMeta.description, ldMeta.keywords].where((s) => s.isNotEmpty).join(' ');
            if (ldMeta.creator.isNotEmpty && authorName.isEmpty) authorName = ldMeta.creator;
          } else {
            await streamed.stream.drain<void>();
          }
        } catch (_) {}
      }

      if (isShortLink) {
        // Resolve redirect + OpenGraph first, then run oEmbed on the resolved canonical URL
        await inspectPublicMeta(canonicalUrl);
        final oRes = await fetchOembed(canonicalUrl);
        if (oRes != null) {
          if (oRes.title.isNotEmpty) title = oRes.title;
          if (oRes.author.isNotEmpty) authorName = oRes.author;
        }
      } else {
        // Canonical URL already known: run official oEmbed AND public meta inspection concurrently!
        final results = await Future.wait([
          fetchOembed(canonicalUrl),
          inspectPublicMeta(canonicalUrl),
        ]);
        final oRes = results.first as ({String title, String author})?;
        if (oRes != null) {
          if (oRes.title.isNotEmpty) title = oRes.title;
          if (oRes.author.isNotEmpty) authorName = oRes.author;
        }
      }

      // Filter out login / challenge walls cleanly
      if (_genericLoginOrChallengeWallRe.hasMatch(title.trim())) title = '';
      if (_genericLoginOrChallengeWallRe.hasMatch(description.trim())) description = '';

      final slugWords = _extractSlugWords(canonicalUrl);
      final combinedContext = [title, description, userNotes, slugWords].where((s) => s.trim().isNotEmpty).join(' ');

      final relatedQueries = extractRelatedQueries(combinedContext);

      if (relatedQueries.isEmpty) {
        return LinkSeedContext(
          platform: platform,
          originalUrl: rawUrl,
          canonicalUrl: canonicalUrl,
          title: title.isEmpty ? null : title,
          authorName: authorName.isEmpty ? null : authorName,
          relatedQueries: const ['#funny', 'funny friends prank', 'comedy pov skit'],
          note: '$platform did not expose public caption metadata; syncing super-social 15–35 #funny vertical clips.',
        );
      }

      return LinkSeedContext(
        platform: platform,
        originalUrl: rawUrl,
        canonicalUrl: canonicalUrl,
        title: title.isEmpty ? null : title,
        authorName: authorName.isEmpty ? null : authorName,
        relatedQueries: relatedQueries,
      );
    } finally {
      if (ownsClient) httpClient.close();
    }
  }

  /// Extracts public `<script type="application/ld+json">` VideoObject fields safely.
  static ({String name, String description, String keywords, String creator}) extractJsonLdVideoMeta(String html) {
    final matches = RegExp(
      r'<script[^>]+type=["\x27]application/ld\+json["\x27][^>]*>([\s\S]*?)</script>',
      caseSensitive: false,
    ).allMatches(html);

    for (final m in matches) {
      final raw = m.group(1)?.trim() ?? '';
      if (raw.isEmpty) continue;
      try {
        final decoded = jsonDecode(raw);
        final list = decoded is List ? decoded : [decoded];
        for (final item in list) {
          if (item is! Map) continue;
          final type = (item['@type']?.toString() ?? '').toLowerCase();
          if (type.contains('video') || item['description'] != null || item['name'] != null) {
            final creatorObj = item['creator'];
            final creatorName = creatorObj is Map ? (creatorObj['name']?.toString() ?? '') : '';
            final kw = item['keywords'] is List
                ? (item['keywords'] as List).join(' ')
                : (item['keywords']?.toString() ?? '');
            return (
              name: DiscoveryFilters.stripHtml(item['name']?.toString() ?? ''),
              description: DiscoveryFilters.stripHtml(item['description']?.toString() ?? ''),
              keywords: DiscoveryFilters.stripHtml(kw),
              creator: DiscoveryFilters.stripHtml(creatorName),
            );
          }
        }
      } catch (_) {}
    }
    return (name: '', description: '', keywords: '', creator: '');
  }

  /// Extracts targeted youth-social `#funny` + caption search queries from user-specified captions or link titles.
  static List<String> extractRelatedQueries(String text) {
    final rawHashtags = RegExp(r'#[a-zA-Z0-9_]+')
        .allMatches(text)
        .map((m) => m.group(0)!.toLowerCase())
        .toList();

    final cleanTokens = text
        .replaceAll(RegExp(r'https?://\S+', caseSensitive: false), ' ')
        .replaceAll(RegExp(r'@[a-zA-Z0-9_]+'), ' ')
        .replaceAll('#', ' ')
        .replaceAll(RegExp(r'[^a-zA-Z0-9\s]'), ' ')
        .split(RegExp(r'\s+'))
        .map((w) => w.trim().toLowerCase())
        .where((w) => w.length >= 3 && !RegExp(r'^\d+$').hasMatch(w) && !_stopwords.contains(w))
        .toList();

    final queries = <String>[];
    final seen = <String>{};
    void addQ(String q) {
      final clean = q.trim().toLowerCase();
      if (clean.length >= 3 && seen.add(clean)) queries.add(clean);
    }

    if (cleanTokens.length >= 2) addQ('${cleanTokens[0]} ${cleanTokens[1]}');
    for (final h in rawHashtags.take(3)) {
      addQ(h);
      final bare = h.substring(1).replaceAll('_', ' ').trim();
      if (bare.length >= 3 && !_stopwords.contains(bare)) {
        addQ(bare == 'funny' ? '#funny' : 'funny $bare');
      }
    }
    for (final t in cleanTokens.take(3)) {
      addQ(t);
    }
    return queries.take(4).toList();
  }

  static Future<String> _readBoundedHtml(http.StreamedResponse streamed, {int maxBytes = 65536}) async {
    final chunks = <int>[];
    try {
      await for (final c in streamed.stream) {
        chunks.addAll(c);
        if (chunks.length >= maxBytes) break;
      }
    } catch (_) {}
    return utf8.decode(chunks.take(maxBytes).toList(), allowMalformed: true);
  }

  static String _extractMetaContent(String html, List<String> keys) {
    for (final key in keys) {
      final patterns = [
        RegExp('''<meta\\b[^>]+(?:property|name)=["']$key["'][^>]+content=["']([^"']+)["']''', caseSensitive: false),
        RegExp('''<meta\\b[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']$key["']''', caseSensitive: false),
      ];
      for (final re in patterns) {
        final m = re.firstMatch(html);
        if (m != null && m.group(1) != null) {
          return DiscoveryFilters.stripHtml(m.group(1)!).trim();
        }
      }
    }
    return '';
  }

  static String _extractSlugWords(String urlStr) {
    try {
      final u = Uri.parse(urlStr);
      final segments = u.pathSegments
          .where((s) => s.isNotEmpty && !RegExp(r'^(?:@|video|watch|shorts|reel|reels|status|\d+|z[a-z0-9]{6,})$', caseSensitive: false).hasMatch(s));
      final words = segments
          .join(' ')
          .replaceAll(RegExp(r'[-_]+'), ' ')
          .replaceAll(RegExp(r'[^a-zA-Z0-9\s]'), ' ')
          .split(RegExp(r'\s+'))
          .where((w) => w.length >= 3 && !RegExp(r'^\d+$').hasMatch(w) && !_stopwords.contains(w.toLowerCase()));
      return words.take(5).join(' ');
    } catch (_) {
      return '';
    }
  }

  static String _detectPlatform(String urlStr) {
    final host = Uri.tryParse(urlStr)?.host.toLowerCase() ?? '';
    if (host.contains('tiktok.com')) return 'TikTok';
    if (host.contains('youtube.com') || host.contains('youtu.be')) return 'YouTube';
    if (host.contains('instagram.com')) return 'Instagram';
    if (host.contains('facebook.com') || host.contains('fb.watch')) return 'Facebook';
    if (host.contains('x.com') || host.contains('twitter.com')) return 'X';
    if (host.contains('vimeo.com')) return 'Vimeo';
    return host.isEmpty ? 'Link' : host.replaceFirst('www.', '');
  }

  static String? _buildOembedUrl(String urlStr) {
    final host = Uri.tryParse(urlStr)?.host.toLowerCase() ?? '';
    final encoded = Uri.encodeQueryComponent(urlStr);
    if (host.contains('tiktok.com')) return 'https://www.tiktok.com/oembed?url=$encoded';
    if (host.contains('youtube.com') || host.contains('youtu.be')) {
      return 'https://www.youtube.com/oembed?url=$encoded&format=json';
    }
    if (host.contains('vimeo.com')) return 'https://vimeo.com/api/oembed.json?url=$encoded';
    return null;
  }
}
