import 'package:flutter/material.dart';
import '../models/video_models.dart';
import '../services/discovery_filters.dart';
import '../state/app_controller.dart';
import '../theme/app_theme.dart';
import '../widgets/gradient_scaffold.dart';

class VideosScreen extends StatefulWidget {
  final AppController controller;

  const VideosScreen({super.key, required this.controller});

  @override
  State<VideosScreen> createState() => _VideosScreenState();
}

class _VideosScreenState extends State<VideosScreen> {
  final _searchCtrl = TextEditingController();

  @override
  void dispose() {
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _confirmAndClearCurrent(BuildContext context) async {
    final c = widget.controller;
    if (c.currentVideoCount == 0) return;

    final action = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Clear Discovered Videos'),
        content: Text(
          'Archive finished clips or the entire current batch so new discoveries stay cleanly separated?\n\n'
          '• Finished clips (downloaded, posted, skipped): ${c.finishedVideoCount}\n'
          '• All active clips in Current: ${c.currentVideoCount}\n\n'
          'Saved MP4 files in your phone\'s Files folder and duplicate prevention stay intact.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Cancel'),
          ),
          if (c.finishedVideoCount > 0 && c.finishedVideoCount < c.currentVideoCount)
            FilledButton.tonal(
              onPressed: () => Navigator.of(ctx).pop('finished'),
              child: Text('Clear Finished (${c.finishedVideoCount})'),
            ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: AppColors.accentRed),
            onPressed: () => Navigator.of(ctx).pop('all'),
            child: Text(
              c.finishedVideoCount == c.currentVideoCount && c.finishedVideoCount > 0
                  ? 'Clear Finished (${c.finishedVideoCount})'
                  : 'Clear All (${c.currentVideoCount})',
            ),
          ),
        ],
      ),
    );
    if (action == null || !context.mounted) return;
    final cleared = await c.clearCurrentVideos(finishedOnly: action == 'finished');
    if (!context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Cleared $cleared video(s) to Archive — tap Discover More for new clips.')),
    );
  }

  Future<void> _runDiscover(BuildContext context, {required bool discoverMore}) async {
    final res = await widget.controller.discoverVideos(discoverMore: discoverMore);
    if (!context.mounted) return;
    final text = (res.discoveredCount == 0 && res.warning != null)
        ? res.warning!
        : 'Discovered ${res.discoveredCount} new clip(s) (${res.duplicateCount} duplicates skipped) — tap Download on any clip you want!';
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.controller;
    final videos = c.allVideos;

    return Column(
      children: [
        // Compact Filter & Search Header
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 10),
          child: Column(
            children: [
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _searchCtrl,
                      onChanged: c.setFeedSearch,
                      decoration: const InputDecoration(
                        hintText: 'Search title or caption…',
                        prefixIcon: Icon(Icons.search_rounded, color: AppColors.accentBlue),
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  GradientButton(
                    label: c.isDiscovering ? 'Syncing…' : (c.hasAnySeenHistory ? 'Discover More' : 'Discover 20'),
                    verticalPadding: 13,
                    onPressed: c.isDiscovering
                        ? null
                        : () => _runDiscover(context, discoverMore: c.hasAnySeenHistory),
                  ),
                ],
              ),
              if (c.isDiscovering) ...[
                const SizedBox(height: 8),
                ClipRRect(
                  borderRadius: BorderRadius.circular(99),
                  child: const LinearProgressIndicator(
                    minHeight: 5,
                    backgroundColor: AppColors.pinkSoft,
                    valueColor: AlwaysStoppedAnimation<Color>(AppColors.accentPink),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    _filterChip('Current (${c.currentVideoCount})', 'all'),
                    const SizedBox(width: 8),
                    _filterChip('✓ Downloaded', 'downloaded'),
                    const SizedBox(width: 8),
                    _filterChip('Queue', 'unprocessed'),
                    const SizedBox(width: 8),
                    _filterChip('Posted', 'posted'),
                    const SizedBox(width: 8),
                    _filterChip('Cleared (${c.clearedVideoCount})', 'cleared'),
                    if (c.currentVideoCount > 0 && c.feedFilter != 'cleared') ...[
                      const SizedBox(width: 8),
                      InkWell(
                        onTap: () => _confirmAndClearCurrent(context),
                        borderRadius: BorderRadius.circular(999),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
                          decoration: BoxDecoration(
                            color: AppColors.redSoft,
                            borderRadius: BorderRadius.circular(999),
                            border: Border.all(color: const Color(0x66F43F5E)),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const Icon(Icons.clear_all_rounded, size: 14, color: AppColors.accentRed),
                              const SizedBox(width: 4),
                              Text(
                                c.finishedVideoCount > 0
                                    ? 'Clear (${c.finishedVideoCount} Done)'
                                    : 'Clear Current',
                                style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.accentRed),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),

        // 2-Column 9:16 Vertical Grid
        Expanded(
          child: videos.isEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: GlassCard(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            c.feedFilter == 'cleared'
                                ? 'No cleared videos'
                                : (c.clearedVideoCount > 0 ? 'Current batch cleared' : 'No videos yet'),
                            style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800),
                          ),
                          const SizedBox(height: 6),
                          Text(
                            c.feedFilter == 'cleared'
                                ? 'Videos you clear from your current batch appear here, cleanly separated from new discoveries.'
                                : 'Tap Discover 20 to fetch fresh vertical EU & US comedy shorts (10s–40s).',
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: AppColors.textSecondary, fontSize: 13),
                          ),
                          if (c.feedFilter != 'cleared') ...[
                            const SizedBox(height: 14),
                            GradientButton(
                              label: c.isDiscovering
                                  ? 'Syncing…'
                                  : (c.hasAnySeenHistory ? 'Discover More (20 New)' : 'Discover 20'),
                              onPressed: c.isDiscovering
                                  ? null
                                  : () => _runDiscover(context, discoverMore: c.hasAnySeenHistory),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ),
                )
              : GridView.builder(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 2,
                    mainAxisSpacing: 14,
                    crossAxisSpacing: 12,
                    childAspectRatio: 0.56,
                  ),
                  itemCount: videos.length,
                  itemBuilder: (context, index) => _VideoGridCard(
                    video: videos[index],
                    controller: c,
                    isClearedView: c.feedFilter == 'cleared',
                  ),
                ),
        ),
      ],
    );
  }

  Widget _filterChip(String label, String value) {
    final active = widget.controller.feedFilter == value;
    return InkWell(
      onTap: () => widget.controller.setFeedFilter(value),
      borderRadius: BorderRadius.circular(999),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 7),
        decoration: BoxDecoration(
          gradient: active ? AppColors.primaryGradient : null,
          color: active ? null : Colors.white,
          borderRadius: BorderRadius.circular(999),
          border: active ? null : Border.all(color: AppColors.borderPink),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w700,
            color: active ? Colors.white : AppColors.textSecondary,
          ),
        ),
      ),
    );
  }
}

class _VideoGridCard extends StatelessWidget {
  final DiscoveredVideo video;
  final AppController controller;
  final bool isClearedView;

  const _VideoGridCard({
    required this.video,
    required this.controller,
    this.isClearedView = false,
  });

  @override
  Widget build(BuildContext context) {
    final dl = video.latestDownload;
    final dur = DiscoveryFilters.formatDuration(video.durationSec);

    return GlassCard(
      padding: EdgeInsets.zero,
      child: InkWell(
        onTap: () => controller.openVideoInQueue(video.id),
        borderRadius: BorderRadius.circular(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (video.thumbnailUrl != null)
                    Image.network(
                      video.thumbnailUrl!,
                      fit: BoxFit.cover,
                      errorBuilder: (_, __, ___) => _fallbackThumb(),
                    )
                  else
                    _fallbackThumb(),
                  Positioned(
                    top: 8,
                    left: 8,
                    right: 8,
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        if (video.isDownloaded)
                          const StatusPill(
                            text: '✓ Saved',
                            bgColor: AppColors.greenSoft,
                            textColor: AppColors.accentGreen,
                          )
                        else if (dl != null && dl.isActive)
                          StatusPill(
                            text: '${dl.progressPct}%',
                            bgColor: AppColors.pinkSoft,
                            textColor: AppColors.accentPink,
                          )
                        else
                          StatusPill(
                            text: video.dimensionsLabel,
                            bgColor: const Color(0xEBFFFFFF),
                            textColor: AppColors.accentBlue,
                          ),
                      ],
                    ),
                  ),
                  if (dur.isNotEmpty)
                    Positioned(
                      bottom: 6,
                      right: 6,
                      child: Container(
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        decoration: BoxDecoration(
                          color: const Color(0xBA1E1B4B),
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text(
                          dur,
                          style: const TextStyle(color: Colors.white, fontSize: 10.5, fontWeight: FontWeight.w700),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    video.title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, height: 1.25),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: InkWell(
                          onTap: () async {
                            if (isClearedView) {
                              await controller.restoreVideo(video.id);
                              if (!context.mounted) return;
                              ScaffoldMessenger.of(context).showSnackBar(
                                const SnackBar(content: Text('Restored video to Current batch.')),
                              );
                            } else if (video.isDownloaded) {
                              await controller.shareForRepost(video, video.originalCaptionText);
                            } else if (dl != null && dl.isActive) {
                              await controller.cancelDownload(dl);
                            } else {
                              final dlRes = await controller.downloadVideo(video);
                              if (!context.mounted) return;
                              if (dlRes.reused && dlRes.download.isCompleted) {
                                ScaffoldMessenger.of(context).showSnackBar(
                                  const SnackBar(content: Text('Already saved in phone Files (duplicate prevented).')),
                                );
                              }
                            }
                          },
                          borderRadius: BorderRadius.circular(8),
                          child: Container(
                            padding: const EdgeInsets.symmetric(vertical: 6),
                            decoration: BoxDecoration(
                              gradient: (isClearedView || (!video.isDownloaded && !(dl != null && dl.isActive)))
                                  ? AppColors.primaryGradient
                                  : null,
                              color: (!isClearedView && video.isDownloaded)
                                  ? AppColors.greenSoft
                                  : (!isClearedView && dl != null && dl.isActive)
                                      ? AppColors.pinkSoft
                                      : null,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            alignment: Alignment.center,
                            child: Text(
                              isClearedView
                                  ? 'Restore'
                                  : video.isDownloaded
                                      ? 'Share'
                                      : (dl != null && dl.isActive)
                                          ? 'Saving ${dl.progressPct}%'
                                          : 'Download',
                              style: TextStyle(
                                fontSize: 11.5,
                                fontWeight: FontWeight.w700,
                                color: (!isClearedView && video.isDownloaded)
                                    ? AppColors.accentGreen
                                    : (!isClearedView && dl != null && dl.isActive)
                                        ? AppColors.accentPink
                                        : Colors.white,
                              ),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                      InkWell(
                        onTap: () async {
                          await controller.copyCaption(video.originalCaptionText);
                          if (!context.mounted) return;
                          ScaffoldMessenger.of(context).showSnackBar(
                            const SnackBar(content: Text('Caption copied.')),
                          );
                        },
                        borderRadius: BorderRadius.circular(8),
                        child: Container(
                          padding: const EdgeInsets.all(6),
                          decoration: BoxDecoration(
                            color: AppColors.blueSoft,
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: const Icon(Icons.copy_rounded, size: 15, color: AppColors.accentBlue),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _fallbackThumb() {
    return Container(
      decoration: const BoxDecoration(gradient: AppColors.pageGradient),
      child: const Center(
        child: Icon(Icons.play_circle_outline_rounded, size: 34, color: AppColors.accentPink),
      ),
    );
  }
}
