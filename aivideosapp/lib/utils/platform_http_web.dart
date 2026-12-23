import 'package:http/http.dart' as http;

http.Client createPlatformHttpClient({int maxConnectionsPerHost = 10}) {
  return http.Client();
}
