import 'package:http/http.dart' as http;

Future<String?> discoverReachableServerUrl(
  http.Client client, {
  required String preferredUrl,
  int port = 8787,
}) async {
  final candidates = <String>{
    if (preferredUrl.trim().isNotEmpty) preferredUrl.trim().replaceFirst(RegExp(r'/+$'), ''),
    'http://127.0.0.1:$port',
    'http://localhost:$port',
  };

  for (final base in candidates) {
    try {
      final res = await client
          .get(Uri.parse('$base/api/health'))
          .timeout(const Duration(milliseconds: 1200));
      if (res.statusCode == 200) return base;
    } catch (_) {}
  }
  return null;
}
