import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'package:crypto/crypto.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import '../data/local_database.dart';
import '../models/video_models.dart';

/// Ultra-fast mobile downloader saving chosen videos directly into the phone's default
/// device Files / Internal Storage (`Download/ClipFlow_Videos` on Android, Apple Files
/// `ClipFlow_Videos` on iPhone) with:
/// - Zero wasted HEAD requests (probes via `Range: bytes=0-262143` GET in 1 round-trip)
/// - Up to 8 concurrent HTTP Range streams with 256 KB buffered `RandomAccessFile` writes (~50x fewer IO hops)
/// - Native single-pass Android MediaStore copy + SHA-256 digest (zero redundant disk reads)
/// - Strict duplicate download prevention (video_id, normalized URL, & SHA-256)
class PhoneDownloadManager {
  static const int maxConcurrentDownloads = 6;
  static const int initialProbeSliceBytes = 262144; // 256 KB first slice
  static const int parallelRangeWorkers = 8;
  static const int ioCoalesceBytes = 262144; // Flush disk every 256 KB
  static const String publicFolderName = 'ClipFlow_Videos';
  static const MethodChannel _storageChannel = MethodChannel('com.clipflow.ai/storage');

  final LocalDatabase database;
  final void Function() onUpdate;
  final void Function(String videoId, int bytesDownloaded, int totalBytes, int progressPct, double bytesPerSec)?
      onProgress;

  final Set<String> _activeVideoIds = {};
  final Set<String> _cancelledDownloadIds = {};
  final Map<String, List<HttpClientRequest>> _activeRequests = {};
  final List<LocalDownload> _pendingQueue = [];
  HttpClient? _sharedHttpClient;
  String? _cachedStoragePath;

  PhoneDownloadManager({
    required this.database,
    required this.onUpdate,
    this.onProgress,
  });

  HttpClient _getClient() {
    return _sharedHttpClient ??= HttpClient()
      ..connectionTimeout = const Duration(seconds: 10)
      ..idleTimeout = const Duration(seconds: 45)
      ..maxConnectionsPerHost = 16
      ..autoUncompress = false;
  }

  /// Resolves the fast temp staging directory + human-readable default device Files folder:
  /// - Android: `Internal Storage / Download / ClipFlow_Videos` (via native MediaStore.Downloads)
  /// - iPhone (iOS): `<Documents>/ClipFlow_Videos` (exposed directly in Apple Files app)
  Future<Directory> getLocalStorageDir() async {
    if (Platform.isAndroid) {
      _cachedStoragePath = 'Internal Storage / Download / $publicFolderName';
      final tempBase = await getTemporaryDirectory();
      final stagingDir = Directory(p.join(tempBase.path, 'clipflow_staging'));
      if (!await stagingDir.exists()) {
        await stagingDir.create(recursive: true);
      }
      return stagingDir;
    }

    final docsDir = await getApplicationDocumentsDirectory();
    final storeDir = Directory(p.join(docsDir.path, publicFolderName));
    if (!await storeDir.exists()) {
      await storeDir.create(recursive: true);
    }
    _cachedStoragePath = 'Files App / On My iPhone / ClipFlow AI / $publicFolderName';
    return storeDir;
  }

  String get displayStoragePath =>
      _cachedStoragePath ??
      (Platform.isAndroid
          ? 'Internal Storage / Download / $publicFolderName'
          : 'Files App / $publicFolderName');

  /// Resolves a shareable filesystem path even when Android MediaStore returned a content:// URI.
  Future<String?> resolveShareableFilePath(LocalDownload dl) async {
    final pathOrUri = dl.filePath;
    if (pathOrUri == null || pathOrUri.isEmpty) return null;
    if (!pathOrUri.startsWith('content://')) {
      return File(pathOrUri).existsSync() ? pathOrUri : null;
    }
    if (!Platform.isAndroid) return null;
    try {
      final path = await _storageChannel.invokeMethod<String>('resolveShareableFile', {
        'contentUri': pathOrUri,
        'fileName': dl.fileName ?? 'clipflow_${dl.videoId}.mp4',
      });
      return (path != null && path.isNotEmpty) ? path : null;
    } catch (_) {
      return null;
    }
  }

  /// Queues a duplicate-safe fast download into the phone's default device files storage.
  Future<({LocalDownload download, bool reused})> enqueueDownload(DiscoveredVideo video) async {
    final existing = await database.findExistingDownload(videoId: video.id, mediaUrl: video.mediaUrl);
    if (existing != null) {
      return (download: existing, reused: true);
    }

    final dl = LocalDownload(
      id: 'dl_${DateTime.now().microsecondsSinceEpoch}_${video.id.substring(0, 6)}',
      videoId: video.id,
      status: 'queued',
      mediaUrl: video.mediaUrl,
      progressPct: 0,
      createdAt: DateTime.now().toUtc().toIso8601String(),
    );
    await database.upsertDownload(dl);
    _pendingQueue.add(dl);
    onUpdate();
    _pumpQueue();
    return (download: dl, reused: false);
  }

  Future<void> cancelDownload(LocalDownload dl) async {
    _pendingQueue.removeWhere((item) => item.id == dl.id);
    _cancelledDownloadIds.add(dl.id);
    final reqs = _activeRequests.remove(dl.id) ?? const [];
    for (final req in reqs) {
      try {
        req.abort();
      } catch (_) {}
    }
    _activeVideoIds.remove(dl.videoId);
    await database.upsertDownload(dl.copyWith(status: 'cancelled', errorMessage: 'Cancelled'));
    onUpdate();
  }

  void _pumpQueue() {
    while (_activeRequests.length < maxConcurrentDownloads && _pendingQueue.isNotEmpty) {
      final next = _pendingQueue.removeAt(0);
      if (_activeVideoIds.contains(next.videoId)) continue;
      _activeVideoIds.add(next.videoId);
      unawaited(_runSingleDownload(next));
    }
  }

  /// Parses `Content-Range: bytes 0-262143/8450123` -> total bytes `8450123`.
  static int? _parseTotalBytesFromContentRange(String? header) {
    if (header == null || header.isEmpty) return null;
    final slashIdx = header.lastIndexOf('/');
    if (slashIdx < 0) return null;
    return int.tryParse(header.substring(slashIdx + 1).trim());
  }

  /// Zero-HEAD single round-trip downloader:
  /// Sends `GET Range: bytes=0-262143`.
  /// - If server answers `206 Partial Content` & remaining bytes > 128 KB: writes the first 256 KB
  ///   AND blasts up to 8 parallel Range workers straight at the resolved CDN URL (`finalUri`)!
  /// - If server answers `200 OK` (ranges ignored) or tiny file: reads the entire body in the same connection!
  Future<({int downloadedBytes, String contentType})> _downloadZeroHeadSmart({
    required LocalDownload initial,
    required Uri sourceUri,
    required File tempFile,
  }) async {
    final startedMs = DateTime.now().millisecondsSinceEpoch;
    final client = _getClient();
    final firstReq = await client.getUrl(sourceUri).timeout(const Duration(seconds: 14));
    (_activeRequests[initial.id] ??= []).add(firstReq);
    firstReq.headers.set(HttpHeaders.userAgentHeader, 'ClipFlowAI-Mobile/1.0');
    firstReq.headers.set(HttpHeaders.acceptHeader, '*/*');
    firstReq.headers.set(HttpHeaders.rangeHeader, 'bytes=0-${initialProbeSliceBytes - 1}');
    firstReq.followRedirects = true;
    firstReq.maxRedirects = 6;

    final firstRes = await firstReq.close().timeout(const Duration(seconds: 18));
    if (firstRes.statusCode < 200 || firstRes.statusCode >= 300) {
      await firstRes.drain<void>();
      throw HttpException('Server returned HTTP ${firstRes.statusCode}');
    }

    final finalUri = firstRes.redirects.isNotEmpty ? firstRes.redirects.last.location : sourceUri;
    final contentType = (firstRes.headers.contentType?.mimeType ?? '').toLowerCase();
    final contentRange = firstRes.headers.value(HttpHeaders.contentRangeHeader);
    final totalFromRange = _parseTotalBytesFromContentRange(contentRange);

    // Case 1: Server honored Range (206) and more bytes remain -> parallelize across 8 connections!
    if (firstRes.statusCode == HttpStatus.partialContent &&
        totalFromRange != null &&
        totalFromRange > initialProbeSliceBytes) {
      final firstBuf = BytesBuilder(copy: false);
      await for (final chunk in firstRes) {
        if (_cancelledDownloadIds.contains(initial.id)) throw const _CancelledException();
        firstBuf.add(chunk);
      }
      final firstBytes = firstBuf.takeBytes();
      var downloadedBytes = firstBytes.length;

      final raf = await tempFile.open(mode: FileMode.write);
      var lastEmitMs = DateTime.now().millisecondsSinceEpoch;
      var writeQueue = Future<void>.value();

      Future<void> flushSliceBlock(int offset, Uint8List bytes) {
        if (bytes.isEmpty) return Future<void>.value();
        writeQueue = writeQueue.then((_) async {
          await raf.setPosition(offset);
          await raf.writeFrom(bytes);
        });
        return writeQueue;
      }

      try {
        await raf.truncate(totalFromRange);
        await flushSliceBlock(0, firstBytes);

        final remainingStart = firstBytes.length;
        final remainingLen = totalFromRange - remainingStart;
        final workerCount = remainingLen >= 2 * 1024 * 1024
            ? parallelRangeWorkers
            : (remainingLen >= 512 * 1024 ? 4 : 2);
        final sliceSize = (remainingLen / workerCount).ceil();
        final slices = <({int start, int end})>[];
        for (var i = 0; i < workerCount; i++) {
          final start = remainingStart + i * sliceSize;
          if (start >= totalFromRange) break;
          final end = (start + sliceSize - 1).clamp(start, totalFromRange - 1);
          slices.add((start: start, end: end));
        }

        await Future.wait(
          slices.map((s) async {
            if (_cancelledDownloadIds.contains(initial.id)) throw const _CancelledException();
            final req = await client.getUrl(finalUri).timeout(const Duration(seconds: 12));
            (_activeRequests[initial.id] ??= []).add(req);
            req.headers.set(HttpHeaders.userAgentHeader, 'ClipFlowAI-Mobile/1.0');
            req.headers.set(HttpHeaders.acceptHeader, '*/*');
            req.headers.set(HttpHeaders.rangeHeader, 'bytes=${s.start}-${s.end}');
            req.followRedirects = true;
            req.maxRedirects = 6;

            final res = await req.close().timeout(const Duration(seconds: 18));
            if (res.statusCode != HttpStatus.partialContent && res.statusCode != HttpStatus.ok) {
              throw HttpException('Range worker returned HTTP ${res.statusCode}');
            }

            var cursor = s.start;
            final coalesce = BytesBuilder(copy: false);

            await for (final chunk in res) {
              if (_cancelledDownloadIds.contains(initial.id)) throw const _CancelledException();
              coalesce.add(chunk);
              downloadedBytes += chunk.length;

              if (coalesce.length >= ioCoalesceBytes) {
                final block = coalesce.takeBytes();
                final writeAt = cursor;
                cursor += block.length;
                await flushSliceBlock(writeAt, block);
              }

              final nowMs = DateTime.now().millisecondsSinceEpoch;
              if (nowMs - lastEmitMs >= 300) {
                lastEmitMs = nowMs;
                final elapsedSec = ((nowMs - startedMs) / 1000.0).clamp(0.1, 3600.0);
                final pct = ((downloadedBytes / totalFromRange) * 100).round().clamp(1, 99);
                onProgress?.call(
                  initial.videoId,
                  downloadedBytes,
                  totalFromRange,
                  pct,
                  downloadedBytes / elapsedSec,
                );
              }
            }

            if (coalesce.isNotEmpty) {
              final block = coalesce.takeBytes();
              await flushSliceBlock(cursor, block);
            }
          }),
        );

        await writeQueue;
        await raf.flush();
        return (downloadedBytes: downloadedBytes, contentType: contentType);
      } finally {
        await raf.close();
      }
    }

    // Case 2: Server returned full body (`200 OK`) or small `206` <= 256 KB -> consume stream directly!
    final sink = tempFile.openWrite();
    try {
      final totalBytes = totalFromRange ?? (firstRes.contentLength > 0 ? firstRes.contentLength : 0);
      var downloadedBytes = 0;
      var lastEmitMs = DateTime.now().millisecondsSinceEpoch;

      await for (final chunk in firstRes) {
        if (_cancelledDownloadIds.contains(initial.id)) throw const _CancelledException();
        sink.add(chunk);
        downloadedBytes += chunk.length;

        final nowMs = DateTime.now().millisecondsSinceEpoch;
        if (nowMs - lastEmitMs >= 300) {
          lastEmitMs = nowMs;
          final elapsedSec = ((nowMs - startedMs) / 1000.0).clamp(0.1, 3600.0);
          final pct = totalBytes > 0 ? ((downloadedBytes / totalBytes) * 100).round().clamp(1, 99) : 50;
          onProgress?.call(
            initial.videoId,
            downloadedBytes,
            totalBytes > 0 ? totalBytes : downloadedBytes,
            pct,
            downloadedBytes / elapsedSec,
          );
        }
      }

      await sink.flush();
      await sink.close();
      return (downloadedBytes: downloadedBytes, contentType: contentType);
    } catch (e) {
      await sink.close().catchError((_) {});
      rethrow;
    }
  }

  Future<String> _computeFileSha256(File file) async {
    final digestOutput = _DigestAccumulator();
    final byteSink = sha256.startChunkedConversion(digestOutput);
    await for (final chunk in file.openRead()) {
      byteSink.add(chunk);
    }
    byteSink.close();
    return digestOutput.digest.toString();
  }

  Future<void> _runSingleDownload(LocalDownload initial) async {
    File? tempFile;

    try {
      var current = initial.copyWith(status: 'downloading', progressPct: 1);
      await database.upsertDownload(current);
      onUpdate();

      final dir = await getLocalStorageDir();
      tempFile = File(p.join(dir.path, '${initial.id}.part'));
      _activeRequests[initial.id] = [];

      final dlRes = await _downloadZeroHeadSmart(
        initial: initial,
        sourceUri: Uri.parse(initial.mediaUrl),
        tempFile: tempFile,
      );

      final downloadedBytes = dlRes.downloadedBytes;
      final contentType = dlRes.contentType;
      if (downloadedBytes == 0) {
        throw const HttpException('Empty video file received.');
      }

      final ext = contentType.contains('webm')
          ? '.webm'
          : contentType.contains('quicktime')
              ? '.mov'
              : '.mp4';
      final mimeType = ext == '.webm'
          ? 'video/webm'
          : ext == '.mov'
              ? 'video/quicktime'
              : 'video/mp4';

      String finalPath;
      String finalName;
      String shaHex;
      String? dupNote;

      if (Platform.isAndroid) {
        finalName = 'clipflow_${initial.videoId}$ext';
        final saved = await _saveToAndroidDefaultDownloads(
          tempFile: tempFile,
          fileName: finalName,
          mimeType: mimeType,
        );
        if (saved != null) {
          tempFile = null; // native MediaStore deleted tempFile after single-pass copy+digest
          shaHex = saved.sha256 ?? await _computeFileSha256(File(saved.filePath));
          final existingBySha = await database.findCompletedDownloadBySha256(shaHex, initial.id);
          if (existingBySha != null && existingBySha.filePath != null) {
            // Remove duplicate MediaStore file so Internal Storage stays clean
            await _storageChannel.invokeMethod<bool>('deleteMediaFile', {
              'filePath': saved.filePath,
              'contentUri': saved.contentUri,
            }).catchError((_) => false);
            finalPath = existingBySha.filePath!;
            finalName = existingBySha.fileName ?? p.basename(finalPath);
            dupNote = 'Duplicate bytes reused — saved phone storage.';
          } else {
            finalPath = saved.filePath;
            finalName = saved.fileName;
            _cachedStoragePath = saved.displayFolder;
          }
        } else {
          shaHex = await _computeFileSha256(tempFile);
          final existingBySha = await database.findCompletedDownloadBySha256(shaHex, initial.id);
          if (existingBySha != null && existingBySha.filePath != null) {
            await tempFile.delete().catchError((_) => tempFile!);
            tempFile = null;
            finalPath = existingBySha.filePath!;
            finalName = existingBySha.fileName ?? p.basename(finalPath);
            dupNote = 'Duplicate bytes reused — saved phone storage.';
          } else {
            final extDir = (await getExternalStorageDirectory()) ?? await getApplicationDocumentsDirectory();
            final fallbackDir = Directory(p.join(extDir.path, publicFolderName));
            if (!await fallbackDir.exists()) await fallbackDir.create(recursive: true);
            final moved = await tempFile.rename(p.join(fallbackDir.path, finalName));
            tempFile = null;
            finalPath = moved.path;
            _cachedStoragePath = fallbackDir.path;
          }
        }
      } else {
        shaHex = await _computeFileSha256(tempFile);
        final existingBySha = await database.findCompletedDownloadBySha256(shaHex, initial.id);
        if (existingBySha != null && existingBySha.filePath != null) {
          await tempFile.delete().catchError((_) => tempFile!);
          tempFile = null;
          finalPath = existingBySha.filePath!;
          finalName = existingBySha.fileName ?? p.basename(finalPath);
          dupNote = 'Duplicate bytes reused — saved phone storage.';
        } else {
          finalName = 'clipflow_${initial.videoId}$ext';
          final destPath = p.join(dir.path, finalName);
          final renamed = await tempFile.rename(destPath);
          finalPath = renamed.path;
          tempFile = null;
        }
      }

      await database.upsertDownload(
        current.copyWith(
          status: 'completed',
          filePath: finalPath,
          fileName: finalName,
          fileSizeBytes: downloadedBytes,
          bytesDownloaded: downloadedBytes,
          progressPct: 100,
          sha256Hash: shaHex,
          errorMessage: dupNote,
        ),
      );
      await database.updateVideoStatus(initial.videoId, 'downloaded');
    } on _CancelledException {
      await _cleanupTemp(tempFile);
    } catch (err) {
      await _cleanupTemp(tempFile);
      await database.upsertDownload(
        initial.copyWith(status: 'failed', errorMessage: err.toString()),
      );
    } finally {
      _activeRequests.remove(initial.id);
      _cancelledDownloadIds.remove(initial.id);
      _activeVideoIds.remove(initial.videoId);
      onUpdate();
      _pumpQueue();
    }
  }

  Future<({String filePath, String? contentUri, String fileName, String? sha256, String displayFolder})?>
      _saveToAndroidDefaultDownloads({
    required File tempFile,
    required String fileName,
    required String mimeType,
  }) async {
    try {
      final res = await _storageChannel.invokeMapMethod<String, dynamic>('saveToPublicDownloads', {
        'sourcePath': tempFile.path,
        'fileName': fileName,
        'mimeType': mimeType,
        'subFolder': publicFolderName,
      });
      if (res == null) return null;
      final filePath = res['filePath'] as String?;
      final contentUri = res['contentUri'] as String?;
      final actualName = (res['fileName'] as String?) ?? fileName;
      final sha256 = res['sha256'] as String?;
      final displayFolder =
          (res['displayFolder'] as String?) ?? 'Internal Storage / Download / $publicFolderName';
      final chosen = (filePath != null && filePath.isNotEmpty) ? filePath : contentUri;
      if (chosen == null || chosen.isEmpty) return null;
      return (
        filePath: chosen,
        contentUri: contentUri,
        fileName: actualName,
        sha256: sha256,
        displayFolder: displayFolder,
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> _cleanupTemp(File? tempFile) async {
    try {
      if (tempFile != null && await tempFile.exists()) {
        await tempFile.delete();
      }
    } catch (_) {}
  }
}

class _CancelledException implements Exception {
  const _CancelledException();
}

class _DigestAccumulator implements Sink<Digest> {
  Digest? _digest;
  Digest get digest => _digest!;

  @override
  void add(Digest data) => _digest = data;

  @override
  void close() {}
}
