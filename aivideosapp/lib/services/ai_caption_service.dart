import 'dart:convert';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import '../models/video_models.dart';

class AiCaptionService {
  static const _secure = FlutterSecureStorage(
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
  );
  static const _keyProvider = 'clipflow_ai_provider';
  static const _keyOpenAi = 'clipflow_openai_key';
  static const _keyGemini = 'clipflow_gemini_key';

  static const List<String> _geminiModelFallbacks = [
    'gemini-2.5-flash',
    'gemini-2.0-flash',
    'gemini-flash-latest',
  ];
  static String? _cachedWorkingGeminiModel;

  final http.Client _client;

  AiCaptionService({http.Client? client}) : _client = client ?? http.Client();

  Future<String?> _safeRead(String key) async {
    try {
      return await _secure.read(key: key);
    } catch (_) {
      return null;
    }
  }

  Future<void> _safeWrite(String key, String value) async {
    try {
      await _secure.write(key: key, value: value);
    } catch (_) {
      // Ignore storage edge errors gracefully
    }
  }

  Future<void> _safeDelete(String key) async {
    try {
      await _secure.delete(key: key);
    } catch (_) {}
  }

  Future<String> getProvider() async {
    final stored = ((await _safeRead(_keyProvider)) ?? 'none').trim().toLowerCase();
    if (stored != 'none') return stored;
    if (await hasGeminiKey()) return 'gemini';
    if (await hasOpenAiKey()) return 'openai';
    return 'none';
  }

  Future<bool> hasOpenAiKey() async => ((await _safeRead(_keyOpenAi)) ?? '').trim().isNotEmpty;

  Future<bool> hasGeminiKey() async => ((await _safeRead(_keyGemini)) ?? '').trim().isNotEmpty;

  Future<bool> isConfigured() async {
    final p = await getProvider();
    if (p == 'gemini') return hasGeminiKey();
    if (p == 'openai') return hasOpenAiKey();
    return (await hasGeminiKey()) || (await hasOpenAiKey());
  }

  Future<void> saveConfig({
    required String provider,
    String? openAiKey,
    String? geminiKey,
    bool clearOpenAi = false,
    bool clearGemini = false,
  }) async {
    if (clearOpenAi) {
      await _safeDelete(_keyOpenAi);
    } else if (openAiKey != null && openAiKey.trim().isNotEmpty) {
      await _safeWrite(_keyOpenAi, openAiKey.trim());
    }

    if (clearGemini) {
      await _safeDelete(_keyGemini);
    } else if (geminiKey != null && geminiKey.trim().isNotEmpty) {
      await _safeWrite(_keyGemini, geminiKey.trim());
    }

    // Auto-select the matching provider when user pastes a key without changing dropdown
    var resolvedProvider = provider.trim().toLowerCase();
    final hasGemNow = await hasGeminiKey();
    final hasOaNow = await hasOpenAiKey();

    if (geminiKey != null && geminiKey.trim().isNotEmpty && resolvedProvider == 'none') {
      resolvedProvider = 'gemini';
    } else if (openAiKey != null && openAiKey.trim().isNotEmpty && resolvedProvider == 'none') {
      resolvedProvider = 'openai';
    } else if (resolvedProvider == 'gemini' && !hasGemNow && hasOaNow) {
      resolvedProvider = 'openai';
    } else if (resolvedProvider == 'openai' && !hasOaNow && hasGemNow) {
      resolvedProvider = 'gemini';
    }

    await _safeWrite(_keyProvider, resolvedProvider);
  }

  /// Verifies the currently saved Gemini or OpenAI key directly against the live API.
  Future<({bool ok, String message})> testConnection({String? overrideGeminiKey, String? overrideOpenAiKey}) async {
    final provider = await getProvider();
    final gem = (overrideGeminiKey != null && overrideGeminiKey.trim().isNotEmpty)
        ? overrideGeminiKey.trim()
        : ((await _safeRead(_keyGemini))?.trim() ?? '');
    final oa = (overrideOpenAiKey != null && overrideOpenAiKey.trim().isNotEmpty)
        ? overrideOpenAiKey.trim()
        : ((await _safeRead(_keyOpenAi))?.trim() ?? '');

    final target = (overrideGeminiKey != null && overrideGeminiKey.trim().isNotEmpty)
        ? 'gemini'
        : (overrideOpenAiKey != null && overrideOpenAiKey.trim().isNotEmpty)
            ? 'openai'
            : (provider != 'none' ? provider : (gem.isNotEmpty ? 'gemini' : (oa.isNotEmpty ? 'openai' : 'none')));

    if (target == 'none' || (target == 'gemini' && gem.isEmpty) || (target == 'openai' && oa.isEmpty)) {
      return (ok: false, message: 'Enter a Gemini or OpenAI API key first.');
    }

    if (target == 'gemini') {
      final res = await _callGemini(
        apiKey: gem,
        systemPrompt: 'Respond with JSON: {"caption":"OK","hashtags":[]}',
        userPrompt: 'Ping',
        temperature: 0.1,
      );
      return (
        ok: res.ok,
        message: res.ok ? '✓ Gemini key verified (${res.modelUsed})!' : (res.error ?? 'Gemini verification failed.'),
      );
    }

    final res = await _callOpenAi(
      apiKey: oa,
      systemPrompt: 'Respond with JSON: {"caption":"OK","hashtags":[]}',
      userPrompt: 'Ping',
      temperature: 0.1,
    );
    return (
      ok: res.ok,
      message: res.ok ? '✓ OpenAI key verified (${res.modelUsed})!' : (res.error ?? 'OpenAI verification failed.'),
    );
  }

  /// Calls the configured real Gemini or OpenAI API to rewrite, shorten, or enhance captions.
  /// Never invents fake AI captions when credentials are missing.
  Future<({bool ok, VideoCaption? caption, String? error})> generateCaption({
    required DiscoveredVideo video,
    required String action, // 'rewrite' | 'shorten'
    required String currentText,
  }) async {
    final provider = await getProvider();
    final openAiKey = (await _safeRead(_keyOpenAi))?.trim() ?? '';
    final geminiKey = (await _safeRead(_keyGemini))?.trim() ?? '';

    final effectiveProvider = provider != 'none'
        ? provider
        : geminiKey.isNotEmpty
            ? 'gemini'
            : openAiKey.isNotEmpty
                ? 'openai'
                : 'none';

    if (effectiveProvider == 'none' ||
        (effectiveProvider == 'openai' && openAiKey.isEmpty) ||
        (effectiveProvider == 'gemini' && geminiKey.isEmpty)) {
      return (
        ok: false,
        caption: null,
        error: 'Add a Gemini or OpenAI API key in Settings to generate AI captions.',
      );
    }

    const sysPrompt =
        'You are a funny short-video social caption writer. Preserve original creator attribution. '
        'Return strict JSON with keys {"caption": string, "hashtags": [string]}.';
    final task = action == 'shorten'
        ? 'Shorten this comedy caption into one punchy, funny sentence under 130 chars with 3 relevant hashtags.'
        : 'Write a witty, engaging comedy repost caption (1-2 sentences) with creator credit and 5 relevant hashtags.';
    final userPrompt = jsonEncode({
      'task': task,
      'title': video.title,
      'creator': video.creatorName,
      'currentCaption': currentText,
    });

    final llmRes = effectiveProvider == 'gemini'
        ? await _callGemini(
            apiKey: geminiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: action == 'shorten' ? 0.5 : 0.75,
          )
        : await _callOpenAi(
            apiKey: openAiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: action == 'shorten' ? 0.5 : 0.75,
          );

    if (!llmRes.ok || llmRes.rawText == null) {
      return (ok: false, caption: null, error: llmRes.error ?? 'AI request failed.');
    }

    final parsed = parseAiCaptionPayload(llmRes.rawText!);
    final caption = VideoCaption(
      id: 'cap_${DateTime.now().microsecondsSinceEpoch}',
      videoId: video.id,
      sourceType: 'ai_generated',
      content: parsed.hashtags.isEmpty ? parsed.caption : '${parsed.caption}\n\n${parsed.hashtags.join(' ')}',
      hashtags: parsed.hashtags,
      modelUsed: llmRes.modelUsed,
      createdAt: DateTime.now().toUtc().toIso8601String(),
    );
    return (ok: true, caption: caption, error: null);
  }

  /// Uses configured Gemini / OpenAI key to turn a TikTok link or user caption into
  /// 3 punchy 15–35 youth social #funny discovery queries.
  Future<List<String>> expandRelatedComedyQueries({
    required String platform,
    String title = '',
    String description = '',
    String userCaption = '',
  }) async {
    final provider = await getProvider();
    final openAiKey = (await _safeRead(_keyOpenAi))?.trim() ?? '';
    final geminiKey = (await _safeRead(_keyGemini))?.trim() ?? '';
    final effectiveProvider = provider != 'none'
        ? provider
        : geminiKey.isNotEmpty
            ? 'gemini'
            : openAiKey.isNotEmpty
                ? 'openai'
                : 'none';
    if (effectiveProvider == 'none' ||
        (effectiveProvider == 'gemini' && geminiKey.isEmpty) ||
        (effectiveProvider == 'openai' && openAiKey.isEmpty)) {
      return const [];
    }

    const sysPrompt =
        'Return strict JSON: {"queries": [string, string, string]}. '
        'Each query must be 1-3 words targeting super-social funny youth (15-35) vertical short comedy videos (#funny, prank, pov, friends, college, dating, gym).';
    final userPrompt = jsonEncode({
      'platform': platform,
      'title': title,
      'description': description,
      'userCaption': userCaption,
    });

    final llmRes = effectiveProvider == 'gemini'
        ? await _callGemini(apiKey: geminiKey, systemPrompt: sysPrompt, userPrompt: userPrompt, temperature: 0.25)
        : await _callOpenAi(apiKey: openAiKey, systemPrompt: sysPrompt, userPrompt: userPrompt, temperature: 0.25);

    if (!llmRes.ok || llmRes.rawText == null) return const [];
    try {
      var cleaned = llmRes.rawText!.trim();
      cleaned = cleaned.replaceFirst(RegExp(r'^```(?:json)?\s*', caseSensitive: false), '');
      cleaned = cleaned.replaceFirst(RegExp(r'\s*```$'), '').trim();
      final decoded = jsonDecode(cleaned);
      if (decoded is Map && decoded['queries'] is List) {
        return (decoded['queries'] as List)
            .map((e) => e.toString().trim())
            .where((s) => s.length >= 3)
            .take(3)
            .toList();
      }
    } catch (_) {}
    return const [];
  }

  /// Uses configured Gemini (or OpenAI) key to plan 4–6 targeted, non-repetitive search queries
  /// for 15–35 youth super-social #funny shorts based on user's caption, link context, or fresh trends.
  Future<({bool usedAi, String? themeSummary, List<String> queries})> planGeminiDiscovery({
    String userInput = '',
    String? linkTitle,
    String? linkPlatform,
    bool discoverMore = false,
    List<String> recentTitles = const [],
  }) async {
    final provider = await getProvider();
    final openAiKey = (await _safeRead(_keyOpenAi))?.trim() ?? '';
    final geminiKey = (await _safeRead(_keyGemini))?.trim() ?? '';
    final effectiveProvider = provider != 'none'
        ? provider
        : geminiKey.isNotEmpty
            ? 'gemini'
            : openAiKey.isNotEmpty
                ? 'openai'
                : 'none';
    if (effectiveProvider == 'none' ||
        (effectiveProvider == 'gemini' && geminiKey.isEmpty) ||
        (effectiveProvider == 'openai' && openAiKey.isEmpty)) {
      return (usedAi: false, themeSummary: null, queries: const <String>[]);
    }

    const sysPrompt =
        'You are the Gemini AI Discovery Curator for ClipFlow AI (vertical 10s-40s comedy shorts for ages 15-35). '
        'Generate 5 diverse, crisp 1-3 word search queries suitable for video search engines (Internet Archive, Pexels, Pixabay, Wikimedia) '
        'that match ultra-social, funny, relatable youth culture (#funny, roommates, college, dating, gym, pranks, friends, reaction). '
        'Avoid kids nursery rhymes, politics, elderly care, or vintage pre-1980 clips. Never repeat topics similar to avoidTitles. '
        'Return strict JSON: {"themeSummary": string (<=80 chars), "queries": [string, string, string, string, string]}.';

    final userPrompt = jsonEncode({
      'userInput': userInput.trim(),
      'linkPlatform': linkPlatform,
      'linkTitle': linkTitle,
      'discoverMore': discoverMore,
      'avoidTitles': recentTitles.take(10).toList(),
    });

    final llmRes = effectiveProvider == 'gemini'
        ? await _callGemini(
            apiKey: geminiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: discoverMore ? 0.8 : 0.55,
            timeoutSec: 5,
            maxOutputTokens: 240,
          )
        : await _callOpenAi(
            apiKey: openAiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: discoverMore ? 0.8 : 0.55,
            timeoutSec: 5,
          );

    if (!llmRes.ok || llmRes.rawText == null) {
      return (usedAi: false, themeSummary: null, queries: const <String>[]);
    }
    return parseGeminiDiscoveryPlan(llmRes.rawText!);
  }

  /// Uses configured Gemini (or OpenAI) key to score & prioritize discovered candidates
  /// so the funniest 15–35 youth social matches appear at the very top of the Queue.
  Future<List<DiscoveredVideo>> curateDiscoveryBatch(
    List<DiscoveredVideo> candidates, {
    String userInput = '',
    String? aiTheme,
    int targetCount = 20,
    int minKeep = 15,
  }) async {
    if (candidates.length <= 2) return candidates;
    final provider = await getProvider();
    final openAiKey = (await _safeRead(_keyOpenAi))?.trim() ?? '';
    final geminiKey = (await _safeRead(_keyGemini))?.trim() ?? '';
    final effectiveProvider = provider != 'none'
        ? provider
        : geminiKey.isNotEmpty
            ? 'gemini'
            : openAiKey.isNotEmpty
                ? 'openai'
                : 'none';
    if (effectiveProvider == 'none' ||
        (effectiveProvider == 'gemini' && geminiKey.isEmpty) ||
        (effectiveProvider == 'openai' && openAiKey.isEmpty)) {
      return candidates.take(targetCount).toList();
    }

    final slice = candidates.take(36).toList();
    final compact = [
      for (var i = 0; i < slice.length; i++)
        {
          'i': i,
          't': slice[i].title,
          'd': slice[i].description.length > 140
              ? slice[i].description.substring(0, 140)
              : slice[i].description,
          's': slice[i].durationSec,
        },
    ];

    const sysPrompt =
        'You curate short funny vertical comedy videos for 15-35 youth social feeds. '
        'Score each candidate 0-100 based on comedic/viral relatability and match to the user request. '
        'Set keep=false for dull lectures, news, spam, or off-age content. '
        'Return strict JSON: {"picks": [{"i": int, "score": int, "keep": bool}]}.';

    final userPrompt = jsonEncode({
      'userInput': userInput.trim(),
      'theme': aiTheme,
      'candidates': compact,
    });

    final llmRes = effectiveProvider == 'gemini'
        ? await _callGemini(
            apiKey: geminiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: 0.2,
            timeoutSec: 5,
            maxOutputTokens: 450,
          )
        : await _callOpenAi(
            apiKey: openAiKey,
            systemPrompt: sysPrompt,
            userPrompt: userPrompt,
            temperature: 0.2,
            timeoutSec: 5,
          );

    if (!llmRes.ok || llmRes.rawText == null) {
      return candidates.take(targetCount).toList();
    }
    return applyGeminiRankings(
      slice,
      llmRes.rawText!,
      targetCount: targetCount,
      minKeep: minKeep,
    );
  }

  /// Pure parser for Gemini discovery query plan (exposed for unit testing).
  static ({bool usedAi, String? themeSummary, List<String> queries}) parseGeminiDiscoveryPlan(String rawText) {
    final obj = _decodeJsonMap(rawText);
    if (obj == null) return (usedAi: false, themeSummary: null, queries: const []);

    final summary = (obj['themeSummary']?.toString() ?? '').trim();
    final rawList = obj['queries'];
    final queries = <String>[];
    final seen = <String>{};
    if (rawList is List) {
      for (final item in rawList) {
        final q = item.toString().trim();
        if (q.length >= 2 && seen.add(q.toLowerCase())) {
          queries.add(q);
        }
        if (queries.length >= 6) break;
      }
    }
    return (
      usedAi: queries.isNotEmpty,
      themeSummary: summary.isEmpty ? null : summary,
      queries: queries,
    );
  }

  /// Pure reranker applying Gemini scores & keep flags while guaranteeing >= `minKeep` items when available.
  static List<DiscoveredVideo> applyGeminiRankings(
    List<DiscoveredVideo> candidates,
    String rawText, {
    int targetCount = 20,
    int minKeep = 15,
  }) {
    final obj = _decodeJsonMap(rawText);
    final rawPicks = obj?['picks'];
    if (rawPicks is! List || rawPicks.isEmpty) {
      return candidates.take(targetCount).toList();
    }

    final scores = <int, ({int score, bool keep})>{};
    for (final p in rawPicks) {
      if (p is! Map) continue;
      final idx = (p['i'] as num?)?.toInt();
      if (idx == null || idx < 0 || idx >= candidates.length) continue;
      final sc = ((p['score'] as num?)?.toInt() ?? 50).clamp(0, 100);
      final keep = p['keep'] != false;
      scores[idx] = (score: sc, keep: keep);
    }

    final kept = <({DiscoveredVideo video, int score})>[];
    final rejected = <({DiscoveredVideo video, int score})>[];

    for (var i = 0; i < candidates.length; i++) {
      final entry = scores[i];
      if (entry == null) {
        kept.add((video: candidates[i], score: 50));
      } else if (entry.keep) {
        kept.add((video: candidates[i], score: entry.score));
      } else {
        rejected.add((video: candidates[i], score: entry.score));
      }
    }

    kept.sort((a, b) => b.score.compareTo(a.score));
    rejected.sort((a, b) => b.score.compareTo(a.score));

    final result = kept.map((e) => e.video).toList();
    if (result.length < minKeep) {
      for (final r in rejected) {
        if (result.length >= minKeep) break;
        result.add(r.video);
      }
    }
    return result.take(targetCount).toList();
  }

  static Map<String, dynamic>? _decodeJsonMap(String rawText) {
    var cleaned = rawText.trim();
    cleaned = cleaned.replaceFirst(RegExp(r'^```(?:json)?\s*', caseSensitive: false), '');
    cleaned = cleaned.replaceFirst(RegExp(r'\s*```$'), '').trim();
    try {
      final decoded = jsonDecode(cleaned);
      if (decoded is Map<String, dynamic>) return decoded;
      if (decoded is Map) return decoded.map((k, v) => MapEntry(k.toString(), v));
      if (decoded is List && decoded.isNotEmpty && decoded.first is Map) {
        return (decoded.first as Map).map((k, v) => MapEntry(k.toString(), v));
      }
    } catch (_) {
      final match = RegExp(r'\{[\s\S]*\}').firstMatch(cleaned);
      if (match != null) {
        try {
          final inner = jsonDecode(match.group(0)!);
          if (inner is Map) return inner.map((k, v) => MapEntry(k.toString(), v));
        } catch (_) {}
      }
    }
    return null;
  }

  Future<({bool ok, String? rawText, String? modelUsed, String? error})> _callGemini({
    required String apiKey,
    required String systemPrompt,
    required String userPrompt,
    required double temperature,
    int timeoutSec = 18,
    int? maxOutputTokens,
  }) async {
    String? lastError;
    final models = _cachedWorkingGeminiModel != null
        ? [_cachedWorkingGeminiModel!, ..._geminiModelFallbacks.where((m) => m != _cachedWorkingGeminiModel)]
        : _geminiModelFallbacks;

    for (final model in models) {
      final uri = Uri.https(
        'generativelanguage.googleapis.com',
        '/v1beta/models/$model:generateContent',
        {'key': apiKey},
      );
      try {
        final res = await _client
            .post(
              uri,
              headers: const {'Content-Type': 'application/json'},
              body: jsonEncode({
                'systemInstruction': {
                  'parts': [
                    {'text': systemPrompt},
                  ],
                },
                'contents': [
                  {
                    'role': 'user',
                    'parts': [
                      {'text': userPrompt},
                    ],
                  },
                ],
                'generationConfig': {
                  'temperature': temperature,
                  'responseMimeType': 'application/json',
                  if (maxOutputTokens != null) 'maxOutputTokens': maxOutputTokens,
                },
              }),
            )
            .timeout(Duration(seconds: timeoutSec));

        Map<String, dynamic> data = const {};
        try {
          final decoded = jsonDecode(res.body);
          if (decoded is Map<String, dynamic>) data = decoded;
        } catch (_) {}

        if (res.statusCode == 200) {
          final candidates = data['candidates'];
          if (candidates is List && candidates.isNotEmpty) {
            final first = candidates.first;
            final content = first is Map ? first['content'] : null;
            final parts = content is Map ? content['parts'] : null;
            if (parts is List) {
              final text = parts
                  .whereType<Map>()
                  .map((p) => (p['text'] ?? '').toString())
                  .where((s) => s.trim().isNotEmpty)
                  .join('\n')
                  .trim();
              if (text.isNotEmpty) {
                _cachedWorkingGeminiModel = model;
                return (ok: true, rawText: text, modelUsed: 'gemini:$model', error: null);
              }
            }
            final finishReason = first is Map ? first['finishReason']?.toString() : null;
            lastError = finishReason != null
                ? 'Gemini stopped generating ($finishReason).'
                : 'Gemini returned an empty response.';
          } else {
            lastError = 'Gemini returned no candidates.';
          }
          continue;
        }

        final errObj = data['error'];
        final apiMsg = errObj is Map ? (errObj['message']?.toString() ?? '') : '';
        lastError = apiMsg.isNotEmpty
            ? 'Gemini ($model): $apiMsg'
            : 'Gemini API error (HTTP ${res.statusCode}).';

        if (res.statusCode == 404 ||
            apiMsg.toLowerCase().contains('not found') ||
            apiMsg.toLowerCase().contains('no longer available') ||
            apiMsg.toLowerCase().contains('not supported')) {
          continue;
        }
        return (ok: false, rawText: null, modelUsed: null, error: lastError);
      } catch (e) {
        lastError = 'Gemini network error: $e';
      }
    }

    return (ok: false, rawText: null, modelUsed: null, error: lastError ?? 'Gemini request failed.');
  }

  Future<({bool ok, String? rawText, String? modelUsed, String? error})> _callOpenAi({
    required String apiKey,
    required String systemPrompt,
    required String userPrompt,
    required double temperature,
    int timeoutSec = 18,
  }) async {
    try {
      final res = await _client
          .post(
            Uri.parse('https://api.openai.com/v1/chat/completions'),
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $apiKey',
            },
            body: jsonEncode({
              'model': 'gpt-4o-mini',
              'temperature': temperature,
              'response_format': {'type': 'json_object'},
              'messages': [
                {'role': 'system', 'content': systemPrompt},
                {'role': 'user', 'content': userPrompt},
              ],
            }),
          )
          .timeout(Duration(seconds: timeoutSec));

      Map<String, dynamic> data = const {};
      try {
        final decoded = jsonDecode(res.body);
        if (decoded is Map<String, dynamic>) data = decoded;
      } catch (_) {}

      if (res.statusCode != 200) {
        final errObj = data['error'];
        final apiMsg = errObj is Map ? (errObj['message']?.toString() ?? '') : '';
        return (
          ok: false,
          rawText: null,
          modelUsed: null,
          error: apiMsg.isNotEmpty ? 'OpenAI: $apiMsg' : 'OpenAI API error (HTTP ${res.statusCode}).',
        );
      }
      final rawText = (data['choices']?[0]?['message']?['content'] as String? ?? '').trim();
      if (rawText.isEmpty) {
        return (ok: false, rawText: null, modelUsed: null, error: 'OpenAI returned an empty response.');
      }
      return (ok: true, rawText: rawText, modelUsed: 'openai:gpt-4o-mini', error: null);
    } catch (e) {
      return (ok: false, rawText: null, modelUsed: null, error: 'OpenAI network error: $e');
    }
  }

  /// Parses raw Gemini/OpenAI output even when wrapped in markdown code fences or a 1-element list.
  static ({String caption, List<String> hashtags}) parseAiCaptionPayload(String rawText) {
    var cleaned = rawText.trim();
    cleaned = cleaned.replaceFirst(RegExp(r'^```(?:json)?\s*', caseSensitive: false), '');
    cleaned = cleaned.replaceFirst(RegExp(r'\s*```$'), '').trim();

    Map<String, dynamic>? obj;
    try {
      final decoded = jsonDecode(cleaned);
      if (decoded is Map<String, dynamic>) {
        obj = decoded;
      } else if (decoded is Map) {
        obj = decoded.map((k, v) => MapEntry(k.toString(), v));
      } else if (decoded is List && decoded.isNotEmpty && decoded.first is Map) {
        obj = (decoded.first as Map).map((k, v) => MapEntry(k.toString(), v));
      }
    } catch (_) {
      final match = RegExp(r'\{[\s\S]*\}').firstMatch(cleaned);
      if (match != null) {
        try {
          final inner = jsonDecode(match.group(0)!);
          if (inner is Map) obj = inner.map((k, v) => MapEntry(k.toString(), v));
        } catch (_) {}
      }
    }

    if (obj != null) {
      final text = (obj['caption']?.toString() ?? '').trim();
      final rawTags = obj['hashtags'];
      final tags = (rawTags is List ? rawTags : const [])
          .map((e) => e.toString().trim())
          .where((e) => e.isNotEmpty)
          .map((e) => e.startsWith('#') ? e : '#${e.replaceAll(' ', '')}')
          .take(8)
          .toList();
      if (text.isNotEmpty) {
        return (caption: text, hashtags: tags);
      }
    }

    return (caption: cleaned, hashtags: const []);
  }
}
