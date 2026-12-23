class VideoCaption {
  final String id;
  final String videoId;
  final String sourceType; // 'original' | 'ai_generated'
  final String content;
  final List<String> hashtags;
  final String? modelUsed;
  final String createdAt;

  const VideoCaption({
    required this.id,
    required this.videoId,
    required this.sourceType,
    required this.content,
    this.hashtags = const [],
    this.modelUsed,
    required this.createdAt,
  });

  String get sourceLabel =>
      sourceType == 'ai_generated' ? 'AI-generated caption' : 'Exact original caption';

  Map<String, Object?> toMap() => {
        'id': id,
        'video_id': videoId,
        'source_type': sourceType,
        'content': content,
        'hashtags_csv': hashtags.join(','),
        'model_used': modelUsed,
        'created_at': createdAt,
      };

  factory VideoCaption.fromMap(Map<String, Object?> map) {
    final rawTags = (map['hashtags_csv'] as String? ?? '').trim();
    return VideoCaption(
      id: map['id'] as String,
      videoId: map['video_id'] as String,
      sourceType: map['source_type'] as String? ?? 'original',
      content: map['content'] as String? ?? '',
      hashtags: rawTags.isEmpty
          ? const []
          : rawTags.split(',').where((e) => e.trim().isNotEmpty).toList(),
      modelUsed: map['model_used'] as String?,
      createdAt: map['created_at'] as String? ?? '',
    );
  }
}

class LocalDownload {
  final String id;
  final String videoId;
  final String status; // 'queued' | 'downloading' | 'completed' | 'failed' | 'cancelled'
  final String mediaUrl;
  final String? filePath;
  final String? fileName;
  final int fileSizeBytes;
  final int bytesDownloaded;
  final int progressPct;
  final String? sha256Hash;
  final String? errorMessage;
  final String createdAt;

  const LocalDownload({
    required this.id,
    required this.videoId,
    required this.status,
    required this.mediaUrl,
    this.filePath,
    this.fileName,
    this.fileSizeBytes = 0,
    this.bytesDownloaded = 0,
    this.progressPct = 0,
    this.sha256Hash,
    this.errorMessage,
    required this.createdAt,
  });

  bool get isCompleted => status == 'completed' && filePath != null && filePath!.isNotEmpty;
  bool get isActive => status == 'queued' || status == 'downloading';

  LocalDownload copyWith({
    String? status,
    String? filePath,
    String? fileName,
    int? fileSizeBytes,
    int? bytesDownloaded,
    int? progressPct,
    String? sha256Hash,
    String? errorMessage,
  }) {
    return LocalDownload(
      id: id,
      videoId: videoId,
      status: status ?? this.status,
      mediaUrl: mediaUrl,
      filePath: filePath ?? this.filePath,
      fileName: fileName ?? this.fileName,
      fileSizeBytes: fileSizeBytes ?? this.fileSizeBytes,
      bytesDownloaded: bytesDownloaded ?? this.bytesDownloaded,
      progressPct: progressPct ?? this.progressPct,
      sha256Hash: sha256Hash ?? this.sha256Hash,
      errorMessage: errorMessage ?? this.errorMessage,
      createdAt: createdAt,
    );
  }

  Map<String, Object?> toMap() => {
        'id': id,
        'video_id': videoId,
        'status': status,
        'media_url': mediaUrl,
        'file_path': filePath,
        'file_name': fileName,
        'file_size_bytes': fileSizeBytes,
        'bytes_downloaded': bytesDownloaded,
        'progress_pct': progressPct,
        'sha256_hash': sha256Hash,
        'error_message': errorMessage,
        'created_at': createdAt,
      };

  factory LocalDownload.fromMap(Map<String, Object?> map) {
    return LocalDownload(
      id: map['id'] as String,
      videoId: map['video_id'] as String,
      status: map['status'] as String? ?? 'queued',
      mediaUrl: map['media_url'] as String? ?? '',
      filePath: map['file_path'] as String?,
      fileName: map['file_name'] as String?,
      fileSizeBytes: (map['file_size_bytes'] as int?) ?? 0,
      bytesDownloaded: (map['bytes_downloaded'] as int?) ?? 0,
      progressPct: (map['progress_pct'] as int?) ?? 0,
      sha256Hash: map['sha256_hash'] as String?,
      errorMessage: map['error_message'] as String?,
      createdAt: map['created_at'] as String? ?? '',
    );
  }
}

class DiscoveredVideo {
  final String id;
  final String sourceType; // 'open_wikimedia' | 'open_archive' | 'rss_feed' | 'direct_url'
  final String sourceName;
  final String externalVideoId;
  final String sourceUrl;
  final String normalizedUrl;
  final String mediaUrl;
  final String title;
  final String description;
  final String creatorName;
  final String? thumbnailUrl;
  final String? publishedAt;
  final int? durationSec;
  final int? width;
  final int? height;
  final String licenseName;
  final String regionTag;
  final String? captionNormHash;
  final String status; // 'discovered' | 'downloaded' | 'posted' | 'skipped'
  final bool isHidden;
  final String discoveredAt;
  final List<VideoCaption> captions;
  final LocalDownload? latestDownload;

  const DiscoveredVideo({
    required this.id,
    required this.sourceType,
    required this.sourceName,
    required this.externalVideoId,
    required this.sourceUrl,
    required this.normalizedUrl,
    required this.mediaUrl,
    required this.title,
    required this.description,
    required this.creatorName,
    this.thumbnailUrl,
    this.publishedAt,
    this.durationSec,
    this.width,
    this.height,
    this.licenseName = 'Open License',
    this.regionTag = 'EU/US',
    this.captionNormHash,
    this.status = 'discovered',
    this.isHidden = false,
    required this.discoveredAt,
    this.captions = const [],
    this.latestDownload,
  });

  bool get isDownloaded => status == 'downloaded' || (latestDownload?.isCompleted ?? false);
  bool get isDownloading => latestDownload?.isActive ?? false;

  String get dimensionsLabel => (width != null && height != null) ? '${width}x$height' : '9:16';

  String get originalCaptionText {
    for (final c in captions) {
      if (c.sourceType == 'original' && c.content.trim().isNotEmpty) return c.content;
    }
    return description.isNotEmpty ? description : title;
  }

  VideoCaption? get latestAiCaption {
    for (final c in captions) {
      if (c.sourceType == 'ai_generated') return c;
    }
    return null;
  }

  DiscoveredVideo copyWith({
    String? status,
    bool? isHidden,
    List<VideoCaption>? captions,
    LocalDownload? latestDownload,
  }) {
    return DiscoveredVideo(
      id: id,
      sourceType: sourceType,
      sourceName: sourceName,
      externalVideoId: externalVideoId,
      sourceUrl: sourceUrl,
      normalizedUrl: normalizedUrl,
      mediaUrl: mediaUrl,
      title: title,
      description: description,
      creatorName: creatorName,
      thumbnailUrl: thumbnailUrl,
      publishedAt: publishedAt,
      durationSec: durationSec,
      width: width,
      height: height,
      licenseName: licenseName,
      regionTag: regionTag,
      captionNormHash: captionNormHash,
      status: status ?? this.status,
      isHidden: isHidden ?? this.isHidden,
      discoveredAt: discoveredAt,
      captions: captions ?? this.captions,
      latestDownload: latestDownload ?? this.latestDownload,
    );
  }

  Map<String, Object?> toMap() => {
        'id': id,
        'source_type': sourceType,
        'source_name': sourceName,
        'external_video_id': externalVideoId,
        'source_url': sourceUrl,
        'normalized_url': normalizedUrl,
        'media_url': mediaUrl,
        'title': title,
        'description': description,
        'creator_name': creatorName,
        'thumbnail_url': thumbnailUrl,
        'published_at': publishedAt,
        'duration_sec': durationSec,
        'width': width,
        'height': height,
        'license_name': licenseName,
        'region_tag': regionTag,
        'caption_norm_hash': captionNormHash,
        'status': status,
        'is_hidden': isHidden ? 1 : 0,
        'discovered_at': discoveredAt,
      };

  factory DiscoveredVideo.fromMap(
    Map<String, Object?> map, {
    List<VideoCaption> captions = const [],
    LocalDownload? latestDownload,
  }) {
    return DiscoveredVideo(
      id: map['id'] as String,
      sourceType: map['source_type'] as String? ?? 'open_wikimedia',
      sourceName: map['source_name'] as String? ?? 'Open Source',
      externalVideoId: map['external_video_id'] as String? ?? '',
      sourceUrl: map['source_url'] as String? ?? '',
      normalizedUrl: map['normalized_url'] as String? ?? '',
      mediaUrl: map['media_url'] as String? ?? '',
      title: map['title'] as String? ?? 'Untitled Clip',
      description: map['description'] as String? ?? '',
      creatorName: map['creator_name'] as String? ?? 'Creator',
      thumbnailUrl: map['thumbnail_url'] as String?,
      publishedAt: map['published_at'] as String?,
      durationSec: map['duration_sec'] as int?,
      width: map['width'] as int?,
      height: map['height'] as int?,
      licenseName: map['license_name'] as String? ?? 'Open License',
      regionTag: map['region_tag'] as String? ?? 'EU/US',
      captionNormHash: map['caption_norm_hash'] as String?,
      status: map['status'] as String? ?? 'discovered',
      isHidden: ((map['is_hidden'] as int?) ?? 0) == 1,
      discoveredAt: map['discovered_at'] as String? ?? '',
      captions: captions,
      latestDownload: latestDownload,
    );
  }
}

class RssFeedSource {
  final String id;
  final String name;
  final String url;
  final bool isActive;
  final String createdAt;

  const RssFeedSource({
    required this.id,
    required this.name,
    required this.url,
    this.isActive = true,
    required this.createdAt,
  });

  Map<String, Object?> toMap() => {
        'id': id,
        'name': name,
        'url': url,
        'is_active': isActive ? 1 : 0,
        'created_at': createdAt,
      };

  factory RssFeedSource.fromMap(Map<String, Object?> map) {
    return RssFeedSource(
      id: map['id'] as String,
      name: map['name'] as String? ?? 'RSS Feed',
      url: map['url'] as String? ?? '',
      isActive: ((map['is_active'] as int?) ?? 1) == 1,
      createdAt: map['created_at'] as String? ?? '',
    );
  }
}

class LinkSeedContext {
  final String platform;
  final String originalUrl;
  final String canonicalUrl;
  final String? title;
  final String? authorName;
  final List<String> relatedQueries;
  final String? note;

  const LinkSeedContext({
    required this.platform,
    required this.originalUrl,
    required this.canonicalUrl,
    this.title,
    this.authorName,
    this.relatedQueries = const [],
    this.note,
  });
}

class DiscoveryResult {
  final int discoveredCount;
  final int duplicateCount;
  final int autoQueuedDownloads;
  final List<String> discoveredVideoIds;
  final LinkSeedContext? seedContext;
  final String? warning;
  final bool usedAi;
  final String? aiTheme;
  final List<String> aiQueries;

  const DiscoveryResult({
    required this.discoveredCount,
    required this.duplicateCount,
    required this.autoQueuedDownloads,
    required this.discoveredVideoIds,
    this.seedContext,
    this.warning,
    this.usedAi = false,
    this.aiTheme,
    this.aiQueries = const [],
  });
}
