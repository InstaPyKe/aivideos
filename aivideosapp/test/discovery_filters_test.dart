import 'dart:convert';
import 'package:aivideosapp/services/discovery_filters.dart';
import 'package:aivideosapp/services/link_seed_service.dart';
import 'package:aivideosapp/services/open_discovery_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  group('DiscoveryFilters', () {
    test('enforces full-screen vertical phone dimensions (9:16, 9:19.5, 2:3)', () {
      expect(DiscoveryFilters.isVerticalPhoneVideo(1080, 1920), isTrue);
      expect(DiscoveryFilters.isVerticalPhoneVideo(720, 1280), isTrue);
      expect(DiscoveryFilters.isVerticalPhoneVideo(1080, 2340), isTrue);

      // Reject horizontal, square, low-res, or missing dimensions
      expect(DiscoveryFilters.isVerticalPhoneVideo(1920, 1080), isFalse);
      expect(DiscoveryFilters.isVerticalPhoneVideo(1080, 1080), isFalse);
      expect(DiscoveryFilters.isVerticalPhoneVideo(200, 360), isFalse);
      expect(DiscoveryFilters.isVerticalPhoneVideo(null, 1920), isFalse);
      expect(DiscoveryFilters.isVerticalPhoneVideo(1080, null), isFalse);
    });

    test('enforces short funny comedy duration (10s to 40s inclusive)', () {
      expect(DiscoveryFilters.isValidShortComedyDuration(10), isTrue);
      expect(DiscoveryFilters.isValidShortComedyDuration(25), isTrue);
      expect(DiscoveryFilters.isValidShortComedyDuration(40), isTrue);

      expect(DiscoveryFilters.isValidShortComedyDuration(9), isFalse);
      expect(DiscoveryFilters.isValidShortComedyDuration(41), isFalse);
      expect(DiscoveryFilters.isValidShortComedyDuration(null), isFalse);
    });

    test('matches comedy content and rejects watermarked or restricted clips', () {
      expect(DiscoveryFilters.isComedyContent('Hilarious street prank skit'), isTrue);
      expect(DiscoveryFilters.isComedyContent('Quarterly earnings briefing'), isFalse);

      expect(
        DiscoveryFilters.isCleanOpenLicensedVideo(
          title: 'Funny standup clip',
          description: 'Recorded in London',
          license: 'CC0 / Public Domain',
        ),
        isTrue,
      );
      expect(
        DiscoveryFilters.isCleanOpenLicensedVideo(
          title: 'Funny clip watermarked preview',
          license: 'CC0',
        ),
        isFalse,
      );
      expect(
        DiscoveryFilters.isCleanOpenLicensedVideo(
          title: 'Funny comedy skit',
          license: 'CC BY-NC-ND 4.0',
        ),
        isFalse,
      );
    });

    test('focuses creator filter on Europe and USA metadata', () {
      expect(
        DiscoveryFilters.isEuropeOrUsaCreator(
          title: 'Funny pub prank',
          creator: 'London Comedy Studio',
          language: 'en-GB',
        ),
        isTrue,
      );
      expect(
        DiscoveryFilters.isEuropeOrUsaCreator(
          title: 'Comedy skit',
          creator: 'Paris Street Laughs',
          language: 'fr',
        ),
        isTrue,
      );
      expect(
        DiscoveryFilters.isEuropeOrUsaCreator(
          title: '面白コメディ',
          creator: 'Tokyo Clips',
          language: 'ja',
        ),
        isFalse,
      );
    });

    test('canonicalizes URLs to prevent duplicate discovery and downloads', () {
      final a = DiscoveryFilters.normalizeUrl('https://www.example.com/clips/123/?utm_source=tiktok&si=abc');
      final b = DiscoveryFilters.normalizeUrl('http://example.com/clips/123');
      expect(a, equals(b));
    });
  });

  group('LinkSeedService', () {
    test('extracts TikTok Lite share URL and strips promo link and boilerplate text', () {
      const shareText =
          'https://vm.tiktok.com/ZSsWqqdgq/ This post is shared via TikTok Lite. '
          'Download TikTok Lite to enjoy more posts: https://www.tiktok.com/tiktoklite';

      final parsed = LinkSeedService.parseInput(shareText);
      expect(parsed.hasLink, isTrue);
      expect(parsed.seedUrl, equals('https://vm.tiktok.com/ZSsWqqdgq/'));
      expect(parsed.userNotes, isEmpty);
    });

    test('extracts related comedy queries from title and hashtags', () {
      final queries = LinkSeedService.extractRelatedQueries(
        'Hilarious elevator prank in London #streetcomedy #funnyfail #fyp',
      );
      expect(queries, isNotEmpty);
      expect(queries.first, contains('hilarious elevator'));
      expect(queries, contains('#streetcomedy'));
    });

    test('extracts JSON-LD VideoObject metadata for public share links', () {
      const html = '''
        <html><head>
          <script type="application/ld+json">
            {"@type": "VideoObject", "name": "Roommate Prank Skit", "description": "So funny #funny #friends", "keywords": "comedy,prank", "creator": {"name": "Sam Comic"}}
          </script>
        </head></html>
      ''';
      final ld = LinkSeedService.extractJsonLdVideoMeta(html);
      expect(ld.name, equals('Roommate Prank Skit'));
      expect(ld.description, contains('#funny'));
      expect(ld.creator, equals('Sam Comic'));
    });
  });

  group('OpenDiscoveryService RSS parser', () {
    test('parses RSS video enclosures including CDATA titles and skips non-video items', () {
      const xml = '''
        <rss version="2.0">
          <channel>
            <item>
              <title><![CDATA[Funny Cat Skit]]></title>
              <description>Hilarious 20 second comedy reaction</description>
              <guid>item-001</guid>
              <enclosure url="https://cdn.example.com/funny_cat.mp4" type="video/mp4" />
            </item>
            <item>
              <title>Podcast Audio Episode</title>
              <guid>item-002</guid>
              <enclosure url="https://cdn.example.com/episode.mp3" type="audio/mpeg" />
            </item>
          </channel>
        </rss>
      ''';

      final items = OpenDiscoveryService.parseRssVideoFeedXml(
        xml,
        feedName: 'Open Comedy Feed',
        feedUrl: 'https://cdn.example.com/feed.xml',
      );
      expect(items.length, equals(1));
      expect(items.first.title, equals('Funny Cat Skit'));
      expect(items.first.mediaUrl, equals('https://cdn.example.com/funny_cat.mp4'));
    });

    test('parses float dimensions, mm:ss durations, Archive search URI, and empty Wikimedia extmetadata arrays', () {
      expect(OpenDiscoveryService.parseIntDimension('270.0'), equals(270));
      expect(OpenDiscoveryService.parseIntDimension(480.0), equals(480));
      expect(OpenDiscoveryService.parseDurationSeconds('31.4'), equals(31));
      expect(OpenDiscoveryService.parseDurationSeconds('0:26'), equals(26));
      expect(OpenDiscoveryService.parseDurationSeconds('00:00:39'), equals(39));

      final uri = OpenDiscoveryService.buildArchiveSearchUri(query: 'funny comedy', page: 2);
      expect(uri.host, equals('archive.org'));
      expect(uri.toString(), contains('fl%5B%5D=identifier'));
      expect(uri.toString(), contains('page=2'));

      // MediaWiki returns `extmetadata: []` (List) when empty and sometimes numeric metadata values
      final parsedWiki = OpenDiscoveryService.parseWikimediaPages([
        {
          'pageid': 12345,
          'title': 'File:Funny_London_Skit.mp4',
          'imageinfo': [
            {
              'url': 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Funny_London_Skit.mp4',
              'mime': 'video/mp4',
              'width': '720.0',
              'height': '1280.0',
              'duration': '22.5',
              'size': 2048000,
              'extmetadata': <dynamic>[],
            },
          ],
        },
        {
          'pageid': 67890,
          'title': 'File:Comedy_Prank.mp4',
          'imageinfo': [
            {
              'url': 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Comedy_Prank.mp4',
              'mime': 'video/mp4',
              'width': 1080,
              'height': 1920,
              'duration': 18,
              'extmetadata': {
                'ObjectName': {'value': 2026},
                'ImageDescription': {'value': 'Hilarious street comedy prank in USA'},
              },
            },
          ],
        },
      ]);
      expect(parsedWiki.length, equals(2));
      expect(parsedWiki.first.durationSec, equals(23));
      expect(parsedWiki.last.title, equals('2026'));

      expect(DiscoveryFilters.minDiscoveryYield, greaterThanOrEqualTo(15));
      expect(DiscoveryFilters.defaultBatchSize, greaterThanOrEqualTo(15));
      expect(DiscoveryFilters.comedyTopics.length, greaterThanOrEqualTo(20));
    });
    test('enforces 15-35 youth social comedy & ranks #funny caption matches first', () {
      expect(DiscoveryFilters.isYouthSocialComedy('Funny college prank with friends #funny #pov'), isTrue);
      expect(DiscoveryFilters.isYouthSocialComedy('Retirement home comedy show 1950s'), isFalse);
      expect(DiscoveryFilters.isYouthSocialComedy('Toddler nursery rhyme funny song'), isFalse);
      expect(DiscoveryFilters.isYouthSocialComedy('January 6 senate hearing comedy roast'), isFalse);

      final socialScore = DiscoveryFilters.scoreYouthSocialRelevance(
        title: 'When your roommate steals your iced coffee 😂 #funny #shorts',
        description: 'Bestie college reaction',
        userCaptionQuery: 'roommate coffee #funny',
      );
      final genericScore = DiscoveryFilters.scoreYouthSocialRelevance(
        title: 'Random comedy clip',
        description: 'Laugh moment',
        userCaptionQuery: 'roommate coffee #funny',
      );
      expect(socialScore, greaterThan(genericScore));

      final queries = LinkSeedService.extractRelatedQueries(
        'POV when your bestie forgets her wallet #funny #collegefriends',
      );
      expect(queries, contains('#funny'));
      expect(queries.any((q) => q.contains('collegefriends') || q.contains('bestie')), isTrue);
    });
  });

  group('Natural Social API Discovery & Localhost Sync', () {
    test('extracts multiple highest-resolution unique-duration vertical clips from Archive collections using addeddate desc', () async {
      final requestedUris = <Uri>[];
      final mockClient = MockClient((req) async {
        requestedUris.add(req.url);
        if (req.url.path == '/advancedsearch.php') {
          return http.Response(
            jsonEncode({
              'response': {
                'docs': [
                  {
                    'identifier': 'tiktok_collection_funny_01',
                    'title': 'Funny Youth TikTok Compilation #funny',
                    'description': 'Hilarious vertical clips #shorts #comedy',
                    'creator': 'US Open Shorts',
                    'language': 'en',
                    'licenseurl': 'https://creativecommons.org/publicdomain/zero/1.0/',
                  },
                ],
              },
            }),
            200,
          );
        }
        if (req.url.path.contains('/metadata/tiktok_collection_funny_01/files')) {
          return http.Response(
            jsonEncode({
              'result': [
                // Lower-res & HD duplicate of clip A (~22s) -> should keep 1080x1920 only
                {'name': 'clip_a_low.mp4', 'width': 270, 'height': 480, 'length': 22.1, 'size': 900000},
                {'name': 'clip_a_hd.mp4', 'width': 1080, 'height': 1920, 'length': 22.2, 'size': 4200000},
                // Distinct second clip B (~15s) -> should also be kept!
                {'name': 'clip_b_hd.mp4', 'width': 720, 'height': 1280, 'length': 15.0, 'size': 3100000},
                // Landscape or wrong duration -> rejected
                {'name': 'clip_c_wide.mp4', 'width': 1920, 'height': 1080, 'length': 20.0, 'size': 5000000},
                {'name': 'clip_d_long.mp4', 'width': 1080, 'height': 1920, 'length': 95.0, 'size': 9000000},
              ],
            }),
            200,
          );
        }
        return http.Response('{}', 404);
      });

      final svc = OpenDiscoveryService(client: mockClient);
      final res = await svc.discoverArchiveMultiTopic(
        topics: ['#funny'],
        userCaptionQuery: '#funny',
        maxResults: 20,
      );

      expect(res.ok, isTrue);
      expect(requestedUris.any((u) => u.queryParameters['sort[]'] == 'addeddate desc'), isTrue);
      expect(res.videos.length, equals(2));
      expect(res.videos.map((v) => v.mediaUrl).any((u) => u.contains('clip_a_hd.mp4')), isTrue);
      expect(res.videos.map((v) => v.mediaUrl).any((u) => u.contains('clip_b_hd.mp4')), isTrue);
      expect(res.videos.map((v) => v.externalVideoId).toSet().length, equals(2));
    });

    test('tests and syncs up to 100 comedy shorts cleanly via localhost backend endpoint', () async {
      int? requestedMaxVideos;
      final mockClient = MockClient((req) async {
        if (req.url.path == '/api/health') {
          return http.Response('{"ok":true}', 200);
        }
        if (req.url.path == '/api/local/discover') {
          final decodedBody = jsonDecode(req.body) as Map<String, dynamic>;
          requestedMaxVideos = (decodedBody['maxVideos'] as num?)?.toInt();
          return http.Response(
            jsonEncode({
              'ok': true,
              'videos': [
                {
                  'id': 'vid_local_1',
                  'sourceType': 'open_archive',
                  'sourceName': 'Internet Archive',
                  'externalVideoId': 'local_ext_1',
                  'sourceUrl': 'https://archive.org/details/local_ext_1',
                  'mediaUrl': 'https://archive.org/download/local_ext_1/clip.mp4',
                  'title': 'Localhost Synced Funny Short #funny',
                  'description': 'Funny friends reaction #shorts',
                  'creatorName': 'UK Creator',
                  'durationSec': 19,
                  'width': 720,
                  'height': 1280,
                },
              ],
            }),
            200,
          );
        }
        return http.Response('{}', 404);
      });

      final svc = OpenDiscoveryService(client: mockClient);
      final health = await svc.testLocalhostServer('http://127.0.0.1:8787');
      expect(health.ok, isTrue);

      final syncRes = await svc.syncFromLocalhostServer(
        baseUrl: 'http://127.0.0.1:8787/',
        query: '#funny',
        maxResults: 100,
      );
      expect(syncRes.ok, isTrue);
      expect(requestedMaxVideos, equals(100));
      expect(DiscoveryFilters.maxBatchSize, equals(100));
      expect(DiscoveryFilters.batchSizeOptions, contains(100));
      expect(syncRes.videos.length, equals(1));
      expect(syncRes.videos.first.title, contains('Localhost Synced'));
      expect(syncRes.videos.first.width, equals(720));
      expect(syncRes.videos.first.height, equals(1280));
    });
  });
}
