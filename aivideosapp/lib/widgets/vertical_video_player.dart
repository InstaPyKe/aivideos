import 'package:flutter/material.dart';
import 'package:video_player/video_player.dart';
import '../models/video_models.dart';
import '../services/discovery_filters.dart';
import '../theme/app_theme.dart';
import '../utils/platform_file.dart';
import 'gradient_scaffold.dart';

/// Clean 9:16 vertical phone-aspect video player.
/// Automatically prefers the downloaded local phone File when available for instant zero-buffering playback.
class VerticalVideoPlayer extends StatefulWidget {
  final DiscoveredVideo video;

  const VerticalVideoPlayer({super.key, required this.video});

  @override
  State<VerticalVideoPlayer> createState() => _VerticalVideoPlayerState();
}

class _VerticalVideoPlayerState extends State<VerticalVideoPlayer> {
  VideoPlayerController? _controller;
  bool _initialized = false;
  bool _muted = false;
  String? _activeSourceKey;
  String? _loadError;

  @override
  void initState() {
    super.initState();
    _initPlayer();
  }

  @override
  void didUpdateWidget(covariant VerticalVideoPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    final nextKey = _computeSourceKey(widget.video);
    if (nextKey != _activeSourceKey) {
      _initPlayer();
    }
  }

  String _computeSourceKey(DiscoveredVideo v) {
    final localPath = v.latestDownload?.isCompleted == true ? v.latestDownload!.filePath : null;
    if (localPath != null) {
      if (localPath.startsWith('content://')) return 'content:$localPath';
      if (localFileExistsSync(localPath)) return 'file:$localPath';
    }
    return 'net:${v.mediaUrl}';
  }

  Future<void> _initPlayer() async {
    final old = _controller;
    _controller = null;
    if (mounted) {
      setState(() {
        _initialized = false;
        _loadError = null;
      });
    }
    await old?.dispose();

    final key = _computeSourceKey(widget.video);
    _activeSourceKey = key;

    try {
      final VideoPlayerController ctrl;
      if (key.startsWith('file:')) {
        ctrl = createLocalFileVideoController(key.substring(5));
      } else if (key.startsWith('content:')) {
        ctrl = VideoPlayerController.contentUri(Uri.parse(key.substring(8)));
      } else {
        ctrl = VideoPlayerController.networkUrl(Uri.parse(widget.video.mediaUrl));
      }
      _controller = ctrl;
      await ctrl.initialize();
      await ctrl.setLooping(true);
      await ctrl.setVolume(_muted ? 0 : 1);
      if (mounted && _activeSourceKey == key) {
        setState(() => _initialized = true);
      }
    } catch (_) {
      if (mounted && _activeSourceKey == key) {
        setState(() => _loadError = 'Preview will play once downloaded locally.');
      }
    }
  }

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  void _togglePlay() {
    final c = _controller;
    if (c == null || !_initialized) return;
    setState(() {
      if (c.value.isPlaying) {
        c.pause();
      } else {
        c.play();
      }
    });
  }

  void _toggleMute() {
    final c = _controller;
    if (c == null) return;
    setState(() {
      _muted = !_muted;
      c.setVolume(_muted ? 0 : 1);
    });
  }

  @override
  Widget build(BuildContext context) {
    final dl = widget.video.latestDownload;
    final dur = DiscoveryFilters.formatDuration(widget.video.durationSec);

    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 320, maxHeight: 480),
        child: AspectRatio(
          aspectRatio: 9 / 16,
          child: Container(
            decoration: BoxDecoration(
              gradient: AppColors.pageGradient,
              borderRadius: BorderRadius.circular(20),
              border: Border.all(color: AppColors.accentPink.withAlpha(90), width: 2),
              boxShadow: const [
                BoxShadow(color: Color(0x28EC4899), blurRadius: 24, offset: Offset(0, 10)),
              ],
            ),
            clipBehavior: Clip.antiAlias,
            child: GestureDetector(
              onTap: _togglePlay,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (_initialized && _controller != null)
                    FittedBox(
                      fit: BoxFit.cover,
                      child: SizedBox(
                        width: _controller!.value.size.width > 0 ? _controller!.value.size.width : 1080,
                        height: _controller!.value.size.height > 0 ? _controller!.value.size.height : 1920,
                        child: VideoPlayer(_controller!),
                      ),
                    )
                  else if (widget.video.thumbnailUrl != null)
                    Image.network(
                      widget.video.thumbnailUrl!,
                      fit: BoxFit.cover,
                      errorBuilder: (_, __, ___) => _placeholder(),
                    )
                  else
                    _placeholder(),

                  // Center Play indicator when paused
                  if (!_initialized || !(_controller?.value.isPlaying ?? false))
                    Center(
                      child: Container(
                        width: 56,
                        height: 56,
                        decoration: const BoxDecoration(
                          gradient: AppColors.primaryGradient,
                          shape: BoxShape.circle,
                          boxShadow: [BoxShadow(color: Color(0x55EC4899), blurRadius: 16)],
                        ),
                        child: Icon(
                          _initialized ? Icons.play_arrow_rounded : Icons.hourglass_top_rounded,
                          color: Colors.white,
                          size: 32,
                        ),
                      ),
                    ),

                  // Top Status Pills
                  Positioned(
                    top: 10,
                    left: 10,
                    right: 10,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        StatusPill(
                          text: widget.video.dimensionsLabel,
                          bgColor: const Color(0xEBFFFFFF),
                          textColor: AppColors.accentBlue,
                        ),
                        if (widget.video.isDownloaded)
                          const StatusPill(
                            text: '✓ Downloaded',
                            bgColor: AppColors.greenSoft,
                            textColor: AppColors.accentGreen,
                          )
                        else if (dl != null && dl.isActive)
                          StatusPill(
                            text: 'Saving ${dl.progressPct}%',
                            bgColor: AppColors.pinkSoft,
                            textColor: AppColors.accentPink,
                          ),
                      ],
                    ),
                  ),

                  // Bottom Mute & Duration Controls
                  Positioned(
                    bottom: 10,
                    left: 10,
                    right: 10,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        if (_initialized)
                          InkWell(
                            onTap: _toggleMute,
                            child: Container(
                              padding: const EdgeInsets.all(6),
                              decoration: BoxDecoration(
                                color: const Color(0xBA1E1B4B),
                                borderRadius: BorderRadius.circular(999),
                              ),
                              child: Icon(
                                _muted ? Icons.volume_off_rounded : Icons.volume_up_rounded,
                                color: Colors.white,
                                size: 17,
                              ),
                            ),
                          )
                        else
                          const SizedBox.shrink(),
                        if (dur.isNotEmpty)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                            decoration: BoxDecoration(
                              color: const Color(0xBA1E1B4B),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Text(
                              dur,
                              style: const TextStyle(
                                color: Colors.white,
                                fontSize: 11.5,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),

                  if (_loadError != null && !_initialized)
                    Positioned(
                      bottom: 44,
                      left: 12,
                      right: 12,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        decoration: BoxDecoration(
                          color: const Color(0xE6FFFFFF),
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Text(
                          _loadError!,
                          textAlign: TextAlign.center,
                          style: const TextStyle(fontSize: 11.5, color: AppColors.textSecondary),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _placeholder() {
    return const Center(
      child: Icon(Icons.video_library_rounded, size: 42, color: AppColors.accentPink),
    );
  }
}
