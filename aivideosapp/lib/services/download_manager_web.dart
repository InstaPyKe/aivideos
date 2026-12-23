import 'package:url_launcher/url_launcher.dart';
import '../data/local_database.dart';
import '../models/video_models.dart';

/// Web (`localhost`) downloader implementation that records download state in LocalDatabase
/// and hands off direct MP4 downloads cleanly to the browser's native download manager.
class PhoneDownloadManager {
  static const int maxConcurrentDownloads = 6;
  static const String publicFolderName = 'ClipFlow_Videos';

  final LocalDatabase database;
  final void Function() onUpdate;
  final void Function(String videoId, int bytesDownloaded, int totalBytes, int progressPct, double bytesPerSec)?
      onProgress;

  PhoneDownloadManager({
    required this.database,
    required this.onUpdate,
    this.onProgress,
  });

  Future<Object?> getLocalStorageDir() async => null;

  String get displayStoragePath => 'Browser Downloads folder ($publicFolderName)';

  Future<String?> resolveShareableFilePath(LocalDownload dl) async => null;

  Future<({LocalDownload download, bool reused})> enqueueDownload(DiscoveredVideo video) async {
    final existing = await database.findExistingDownload(videoId: video.id, mediaUrl: video.mediaUrl);
    if (existing != null) {
      return (download: existing, reused: true);
    }

    final fileName = 'clipflow_${video.id}.mp4';
    final initial = LocalDownload(
      id: 'dl_${DateTime.now().microsecondsSinceEpoch}_${video.id.substring(0, 6)}',
      videoId: video.id,
      status: 'downloading',
      mediaUrl: video.mediaUrl,
      fileName: fileName,
      progressPct: 35,
      createdAt: DateTime.now().toUtc().toIso8601String(),
    );
    await database.upsertDownload(initial);
    onUpdate();

    try {
      final uri = Uri.parse(video.mediaUrl);
      await launchUrl(uri, mode: LaunchMode.externalApplication);
      final done = initial.copyWith(
        status: 'completed',
        filePath: video.mediaUrl,
        fileName: fileName,
        progressPct: 100,
      );
      await database.upsertDownload(done);
      await database.updateVideoStatus(video.id, 'downloaded');
      onUpdate();
      return (download: done, reused: false);
    } catch (err) {
      final failed = initial.copyWith(status: 'failed', errorMessage: err.toString());
      await database.upsertDownload(failed);
      onUpdate();
      return (download: failed, reused: false);
    }
  }

  Future<void> cancelDownload(LocalDownload dl) async {
    await database.upsertDownload(dl.copyWith(status: 'cancelled', errorMessage: 'Cancelled'));
    onUpdate();
  }
}
