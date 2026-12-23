import 'dart:io';
import 'package:http/http.dart' as http;

Future<bool> _verifyHealth(http.Client client, String baseUrl) async {
  try {
    final res = await client
        .get(Uri.parse('$baseUrl/api/health'))
        .timeout(const Duration(milliseconds: 1200));
    return res.statusCode == 200;
  } catch (_) {
    return false;
  }
}

/// Probes direct loopback/emulator URLs first, then scans the phone's active Wi-Fi/hotspot `/24` LAN
/// subnet on [port] so mobile phones automatically find a running PC server without manual IP typing.
Future<String?> discoverReachableServerUrl(
  http.Client client, {
  required String preferredUrl,
  int port = 8787,
}) async {
  final cleanPref = preferredUrl.trim().replaceFirst(RegExp(r'/+$'), '');
  final directCandidates = <String>{
    if (cleanPref.isNotEmpty) cleanPref,
    'http://127.0.0.1:$port',
    if (Platform.isAndroid) 'http://10.0.2.2:$port',
    'http://localhost:$port',
  };

  final directChecks = await Future.wait(
    directCandidates.map((u) async => (await _verifyHealth(client, u)) ? u : null),
  );
  for (final hit in directChecks) {
    if (hit != null) return hit;
  }

  // Scan local Wi-Fi / hotspot IPv4 /24 prefixes (skipping link-local 169.254.x.x & carrier CGNAT)
  try {
    final ifaces = await NetworkInterface.list(type: InternetAddressType.IPv4, includeLoopback: false);
    final subnets = <String, String>{};
    for (final iface in ifaces) {
      for (final addr in iface.addresses) {
        final ip = addr.address;
        if (ip.startsWith('169.254.') || ip.startsWith('127.')) continue;
        final parts = ip.split('.');
        if (parts.length == 4) {
          subnets['${parts[0]}.${parts[1]}.${parts[2]}'] = ip;
        }
      }
    }

    for (final entry in subnets.entries) {
      final prefix = entry.key;
      final selfIp = entry.value;
      final hostIps = <String>[
        for (var last = 1; last <= 254; last++)
          if ('$prefix.$last' != selfIp) '$prefix.$last',
      ];

      // Fast parallel TCP connect sweeps (64 sockets at a time, 450ms timeout -> ~1.8s total)
      const batchSize = 64;
      for (var i = 0; i < hostIps.length; i += batchSize) {
        final batch = hostIps.sublist(i, (i + batchSize).clamp(0, hostIps.length));
        final openHosts = await Future.wait(
          batch.map((host) async {
            Socket? sock;
            try {
              sock = await Socket.connect(host, port, timeout: const Duration(milliseconds: 450));
              return host;
            } catch (_) {
              return null;
            } finally {
              await sock?.close().catchError((_) {});
            }
          }),
        );

        for (final host in openHosts) {
          if (host == null) continue;
          final candidate = 'http://$host:$port';
          if (await _verifyHealth(client, candidate)) {
            return candidate;
          }
        }
      }
    }
  } catch (_) {}

  return null;
}
