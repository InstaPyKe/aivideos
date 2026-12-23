import 'dart:io';
import 'package:http/http.dart' as http;
import 'package:http/io_client.dart';

http.Client createPlatformHttpClient({int maxConnectionsPerHost = 10}) {
  return IOClient(
    HttpClient()
      ..connectionTimeout = const Duration(seconds: 9)
      ..idleTimeout = const Duration(seconds: 30)
      ..maxConnectionsPerHost = maxConnectionsPerHost,
  );
}
