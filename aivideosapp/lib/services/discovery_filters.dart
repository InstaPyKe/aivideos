import 'dart:convert';
import 'package:crypto/crypto.dart';

class DiscoveryFilters {
  static const int minDurationSec = 10;
  static const int maxDurationSec = 40;
  static const int minDiscoveryYield = 15;
  static const int defaultBatchSize = 100;
  static const int maxBatchSize = 100;
  static const List<int> batchSizeOptions = [20, 50, 100];

  /// Youth (15–35) super-social & funny #funny / #shorts / #reels comedy rotation topics.
  static const List<String> comedyTopics = [
    '#funny',
    'funny friends prank',
    'comedy pov skit',
    'college campus funny',
    'dating funny comedy',
    'roommate funny skit',
    'funny gym reaction',
    'weekend party funny',
    'bestie funny meme',
    'relatable funny shorts',
    'street interview funny',
    'couple comedy skit',
    'office work funny',
    'standup comedy funny',
    'hilarious social prank',
    'funny reaction meme',
    'university comedy',
    'roadtrip funny clip',
    'coffee shop funny',
    'sibling prank funny',
    'british youth comedy',
    'american funny shorts',
    'awkward moment funny',
    'night out comedy',
  ];

  static const List<String> _comedyTerms = [
    'funny', 'comedy', 'humor', 'humour', 'laugh', 'laughing', 'joke', 'jokes',
    'skit', 'sketch', 'prank', 'pranks', 'standup', 'stand-up', 'meme', 'memes',
    'hilarious', 'parody', 'satire', 'comic', 'blooper', 'bloopers', 'fail', 'fails',
    'gag', 'gags', 'roast', 'comedian', 'silly', 'amusing', 'slapstick', 'clown',
    'lol', 'lmao', 'haha', 'funniest', 'humorous', 'banter', 'spoof', 'pov',
    'relatable', 'cringe', 'heckler', 'goofy', 'troll', 'react',
  ];

  static const List<String> _youthSocialBoostTerms = [
    'shorts', 'tiktok', 'reels', 'pov', 'friends', 'bestie', 'bro', 'broski',
    'roommate', 'college', 'campus', 'uni', 'student', 'dating', 'couple',
    'girlfriend', 'boyfriend', 'crush', 'gym', 'party', 'weekend', 'club',
    'meme', 'relatable', 'prank', 'street', 'interview', 'reaction', 'challenge',
    'vibe', 'groupchat', 'social', 'viral', 'trending', 'texting', 'genz',
    'millennial', 'young', 'youth', 'awkward', 'workplace', 'coffee',
  ];

  /// Rejects off-audience content outside 15–35 youth social vibe (toddlers, elderly care, politics, vintage archival reels).
  static const List<String> _offAudienceTerms = [
    'retirement home', 'nursing home', 'senior citizen', 'elderly care', 'geriatric',
    'toddler', 'baby shark', 'nursery rhyme', 'kindergarten', 'preschool', 'lullaby',
    'cocomelon', 'phonics', 'abc song', 'toddler learning',
    'january 6', 'senate hearing', 'congressional', 'presidential debate', 'election campaign',
    'newsreel', '1920s', '1930s', '1940s', '1950s', '1960s', '1970s', 'silent film',
    'sermon', 'church service', 'quarterly earnings', 'webinar',
    'epstein', 'pedophile', 'true crime', 'murder case', 'dictator', 'shocking stats',
  ];

  static const List<String> _restrictedOrWatermarkTerms = [
    'watermarked', 'watermark', 'all rights reserved', 'copyrighted', '© all rights',
    'shutterstock', 'getty images', 'istock', 'alamy', 'pond5', 'storyblocks',
    'stock preview', 'for preview only', 'non-commercial only', 'cc-by-nc', 'cc by-nc', 'by-nc-nd',
  ];

  static const Set<String> _allowedEuUsLanguages = {
    '', 'un', 'en', 'fr', 'de', 'es', 'it', 'nl', 'pt', 'pl', 'sv', 'no', 'da', 'fi', 'cs', 'ro', 'el', 'hu', 'ga',
  };

  static final RegExp _nonEuUsScriptRe = RegExp(
    r'[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]',
  );

  static const List<String> _trackingParams = [
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'si', 'feature', 'fbclid', 'gclid', 'igshid', 's', 't', 'pp', 'ref',
  ];

  /// Strictly enforces full-screen vertical phone / TikTok dimensions (9:16, 9:19.5, 9:20, 2:3).
  static bool isVerticalPhoneVideo(int? width, int? height) {
    if (width == null || height == null || width <= 0 || height <= 0) return false;
    if (height <= width) return false;
    if (height < 480) return false;
    final ratio = width / height;
    return ratio >= 0.42 && ratio <= 0.75;
  }

  /// Strictly enforces short funny video length (10s to 40s inclusive).
  static bool isValidShortComedyDuration(
    int? durationSec, {
    int minSec = minDurationSec,
    int maxSec = maxDurationSec,
  }) {
    if (durationSec == null) return false;
    return durationSec >= minSec && durationSec <= maxSec;
  }

  /// Checks whether title/description matches funny/comedy content.
  static bool isComedyContent(String text) {
    final lower = text.toLowerCase();
    if (lower.isEmpty) return false;
    return _comedyTerms.any((t) => lower.contains(t));
  }

  /// Ensures videos match a 15–35 youth social & funny audience (rejecting toddlers, vintage archival, politics, elderly care).
  static bool isYouthSocialComedy(String text) {
    final lower = text.toLowerCase();
    if (lower.isEmpty) return false;
    if (!isComedyContent(lower)) return false;
    if (_offAudienceTerms.any((t) => lower.contains(t))) return false;
    return true;
  }

  /// Scores how strongly a clip matches 15–35 youth social humor AND any user-specified caption/#funny query.
  static int scoreYouthSocialRelevance({
    required String title,
    required String description,
    String userCaptionQuery = '',
  }) {
    final combined = '$title $description'.toLowerCase();
    var score = 0;

    if (combined.contains('#funny')) score += 25;
    if (combined.contains('#shorts') || combined.contains('#tiktok') || combined.contains('#reels')) score += 20;

    for (final term in _youthSocialBoostTerms) {
      if (combined.contains(term)) score += 8;
    }

    final captionTokens = extractCaptionSearchTokens(userCaptionQuery);
    for (final tok in captionTokens) {
      if (combined.contains(tok)) score += 30;
    }
    return score;
  }

  /// Extracts clean searchable words and #hashtags from a user-entered caption.
  static List<String> extractCaptionSearchTokens(String raw) {
    final lower = raw.toLowerCase();
    final hashMatches = RegExp(r'#([a-z0-9_]+)').allMatches(lower).map((m) => m.group(1)!).toList();
    final words = lower
        .replaceAll(RegExp(r'https?://\S+'), ' ')
        .replaceAll('#', ' ')
        .replaceAll(RegExp(r'[^a-z0-9\s]'), ' ')
        .split(RegExp(r'\s+'))
        .where((w) => w.length >= 3)
        .toList();
    final seen = <String>{};
    final out = <String>[];
    for (final token in [...hashMatches, ...words]) {
      if (seen.add(token)) out.add(token);
      if (out.length >= 8) break;
    }
    return out;
  }

  /// Filters out watermarked, stock-preview, and restrictively copyrighted clips.
  static bool isCleanOpenLicensedVideo({
    String title = '',
    String description = '',
    String license = '',
  }) {
    final combined = '$title $description $license'.toLowerCase();
    if (_restrictedOrWatermarkTerms.any((t) => combined.contains(t))) return false;
    final lic = license.toLowerCase().trim();
    if (lic.isNotEmpty &&
        (lic.contains('nc') || lic.contains('nd') || lic.contains('copyrighted') || lic.contains('fair use'))) {
      return false;
    }
    return true;
  }

  /// Keeps creator/video metadata focused on Europe and USA creators.
  static bool isEuropeOrUsaCreator({
    String title = '',
    String description = '',
    String creator = '',
    String language = '',
  }) {
    final combined = '$title $description $creator';
    if (_nonEuUsScriptRe.hasMatch(combined)) return false;
    final lang = language.toLowerCase();
    final prefix = lang.length >= 2 ? lang.substring(0, 2) : lang;
    if (prefix.isNotEmpty && !_allowedEuUsLanguages.contains(prefix)) return false;
    return true;
  }

  /// Canonicalizes URLs by stripping tracking parameters & trailing slashes for duplicate prevention.
  static String normalizeUrl(String rawUrl) {
    final trimmed = rawUrl.trim();
    if (trimmed.isEmpty) return '';
    try {
      final uri = Uri.parse(trimmed);
      final host = uri.host.toLowerCase().replaceFirst(RegExp(r'^www\.'), '');
      final filteredParams = Map<String, String>.from(uri.queryParameters);
      for (final p in _trackingParams) {
        filteredParams.remove(p);
      }
      final cleanPath = uri.path.replaceFirst(RegExp(r'/+$'), '');
      final rebuilt = Uri(
        scheme: 'https',
        host: host,
        path: cleanPath.isEmpty ? '/' : cleanPath,
        queryParameters: filteredParams.isEmpty ? null : filteredParams,
      );
      return rebuilt.toString();
    } catch (_) {
      return trimmed.toLowerCase();
    }
  }

  static String normalizeCaption(String text) {
    return text
        .toLowerCase()
        .replaceAll(RegExp(r'https?://\S+'), ' ')
        .replaceAll(RegExp(r'[@#][a-z0-9_]+'), ' ')
        .replaceAll(RegExp(r'[^a-z0-9\s]'), ' ')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
  }

  static String? computeCaptionHash(String text) {
    final norm = normalizeCaption(text);
    if (norm.length < 18) return null;
    return sha256.convert(utf8.encode(norm)).toString();
  }

  static String stripHtml(String raw) {
    return raw
        .replaceAll(RegExp(r'<script[\s\S]*?</script>', caseSensitive: false), ' ')
        .replaceAll(RegExp(r'<style[\s\S]*?</style>', caseSensitive: false), ' ')
        .replaceAll(RegExp(r'<br\s*/?>', caseSensitive: false), '\n')
        .replaceAll(RegExp(r'</p>', caseSensitive: false), '\n')
        .replaceAll(RegExp(r'<[^>]+>'), '')
        .replaceAll('&amp;', '&')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&#39;', "'")
        .replaceAll('&nbsp;', ' ')
        .replaceAll(RegExp(r'[ \t]+\n'), '\n')
        .replaceAll(RegExp(r'\n{3,}'), '\n\n')
        .trim();
  }

  static List<String> extractHashtags(String text) {
    final matches = RegExp(r'#[a-zA-Z0-9_]+').allMatches(text);
    final seen = <String>{};
    final tags = <String>[];
    for (final m in matches) {
      final tag = m.group(0)!;
      if (seen.add(tag.toLowerCase())) tags.add(tag);
      if (tags.length >= 10) break;
    }
    return tags;
  }

  static String formatDuration(int? seconds) {
    if (seconds == null || seconds < 0) return '';
    final m = seconds ~/ 60;
    final s = seconds % 60;
    return '$m:${s.toString().padLeft(2, '0')}';
  }

  static String formatBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1048576) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / 1048576).toStringAsFixed(2)} MB';
  }
}
