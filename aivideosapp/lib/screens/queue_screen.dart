import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';
import '../models/video_models.dart';
import '../services/discovery_filters.dart';
import '../state/app_controller.dart';
import '../theme/app_theme.dart';
import '../widgets/gradient_scaffold.dart';
import '../widgets/vertical_video_player.dart';

class QueueScreen extends StatefulWidget {
  final AppController controller;

  const QueueScreen({super.key, required this.controller});

  @override
  State<QueueScreen> createState() => _QueueScreenState();
}

class _QueueScreenState extends State<QueueScreen> {
  final _searchCtrl = TextEditingController();
  final _captionCtrl = TextEditingController();
  String? _boundVideoId;
  String? _boundCaptionKey;

  static const List<String> _quickSocialTags = [
    '#funny',
    '#pov',
    '#prank',
    '#friends',
    '#dating',
    '#college',
    '#gym',
    '#meme',
  ];

  @override
  void dispose() {
    _searchCtrl.dispose();
    _captionCtrl.dispose();
    super.dispose();
  }

  void _syncCaptionController(DiscoveredVideo? video) {
    if (video == null) return;
    final effectiveText = video.originalCaptionText;
    final key = '${video.id}|original';
    if (_boundVideoId != video.id || _boundCaptionKey != key) {
      _boundVideoId = video.id;
      _boundCaptionKey = key;
      _captionCtrl.text = effectiveText;
    }
  }

  Future<void> _runDiscover({bool discoverMore = false}) async {
    FocusScope.of(context).unfocus();
    final res = await widget.controller.discoverVideos(
      rawInput: _searchCtrl.text,
      discoverMore: discoverMore,
    );
    if (!mounted) return;
    if (res.discoveredCount == 0 && res.warning != null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(res.warning!), duration: const Duration(seconds: 4)),
      );
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          'Discovered ${res.discoveredCount} new clip(s) (${res.duplicateCount} duplicates skipped) — tap Download on any clip you want!',
        ),
      ),
    );
  }

  Future<void> _confirmAndClear() async {
    final c = widget.controller;
    if (c.currentVideoCount == 0) return;

    final action = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Clear Discovered Videos'),
        content: Text(
          'Organize your Queue cleanly before discovering more clips.\n\n'
          '• Finished clips (downloaded, posted, or skipped): ${c.finishedVideoCount}\n'
          '• All active clips in current batch: ${c.currentVideoCount}\n\n'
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

    if (action == null || !mounted) return;
    final cleared = await c.clearCurrentVideos(finishedOnly: action == 'finished');
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          'Cleared $cleared video(s) to Archive — tap Discover More to sync fresh clips.',
        ),
      ),
    );
  }

  Future<void> _handleMainDownloadAndCopy(DiscoveredVideo video) async {
    await widget.controller.copyCaption(_captionCtrl.text);
    final res = await widget.controller.downloadVideo(video);
    if (!mounted) return;
    final msg = res.reused && res.download.isCompleted
        ? '✓ Already saved on phone (duplicate prevented) & caption copied!'
        : res.download.isCompleted
            ? '✓ Saved to ${widget.controller.localStoragePath} & caption copied!'
            : 'Caption copied! Downloading video fast to your phone Files folder…';
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(msg)));
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.controller;
    final video = c.currentVideo;
    _syncCaptionController(video);

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 28),
      children: [
        // 1. Clean Top Discover Bar (TikTok Link, Caption, or #funny Hashtag)
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _searchCtrl,
                textInputAction: TextInputAction.search,
                onSubmitted: (_) => _runDiscover(discoverMore: c.hasAnySeenHistory),
                decoration: const InputDecoration(
                  hintText: 'Paste TikTok link or caption (#funny, prank)…',
                  prefixIcon: Icon(Icons.search_rounded, color: AppColors.accentPink),
                ),
              ),
            ),
            const SizedBox(width: 8),
            GradientButton(
              label: c.isDiscovering
                  ? 'Syncing…'
                  : (c.hasAnySeenHistory ? 'Discover More' : 'Discover ${c.batchSize}'),
              onPressed: c.isDiscovering ? null : () => _runDiscover(discoverMore: c.hasAnySeenHistory),
              verticalPadding: 13,
            ),
            if (c.currentVideoCount > 0) ...[
              const SizedBox(width: 6),
              IconButton(
                tooltip: 'Clear finished or current videos',
                onPressed: c.isDiscovering ? null : _confirmAndClear,
                style: IconButton.styleFrom(
                  backgroundColor: Colors.white,
                  side: const BorderSide(color: AppColors.borderPink),
                  padding: const EdgeInsets.all(11),
                ),
                icon: const Icon(Icons.cleaning_services_rounded, color: AppColors.accentRed, size: 20),
              ),
            ],
          ],
        ),
        const SizedBox(height: 10),
        // 1a. Natural Social API Sync Status + 15–35 Super-Social #funny Quick-Search Chips
        Row(
          children: [
            InkWell(
              onTap: () => c.setTab(2),
              borderRadius: BorderRadius.circular(999),
              child: StatusPill(
                text: c.lastSyncUsedLocalhost ? '🌐 Localhost Sync' : '⚡ Natural Social API',
                bgColor: c.lastSyncUsedLocalhost ? AppColors.blueSoft : AppColors.pinkSoft,
                textColor: c.lastSyncUsedLocalhost ? AppColors.accentBlue : AppColors.accentPink,
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    for (final size in DiscoveryFilters.batchSizeOptions) ...[
                      InkWell(
                        onTap: c.isDiscovering ? null : () => c.setBatchSize(size),
                        borderRadius: BorderRadius.circular(999),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                          decoration: BoxDecoration(
                            gradient: c.batchSize == size ? AppColors.primaryGradient : null,
                            color: c.batchSize == size ? null : Colors.white,
                            borderRadius: BorderRadius.circular(999),
                            border: c.batchSize == size ? null : Border.all(color: AppColors.borderBlue),
                          ),
                          child: Text(
                            '$size vids',
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w800,
                              color: c.batchSize == size ? Colors.white : AppColors.accentBlue,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                    ],
                    for (final tag in _quickSocialTags) ...[
                      InkWell(
                        onTap: c.isDiscovering
                            ? null
                            : () {
                                _searchCtrl.text = tag;
                                _runDiscover(discoverMore: c.hasAnySeenHistory);
                              },
                        borderRadius: BorderRadius.circular(999),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
                          decoration: BoxDecoration(
                            color: Colors.white,
                            borderRadius: BorderRadius.circular(999),
                            border: Border.all(color: AppColors.borderPink),
                          ),
                          child: Text(
                            tag,
                            style: const TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w700,
                              color: AppColors.accentPink,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 6),
                    ],
                  ],
                ),
              ),
            ),
          ],
        ),

        // 1b. Live Discovery Progress Banner
        if (c.isDiscovering) ...[
          const SizedBox(height: 12),
          GlassCard(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(
                        strokeWidth: 2.2,
                        valueColor: AlwaysStoppedAnimation<Color>(AppColors.accentPink),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        c.discoveryStatusText ?? 'Discovering 15–20+ funny vertical shorts…',
                        style: const TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w700,
                          color: AppColors.textPrimary,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                ClipRRect(
                  borderRadius: BorderRadius.circular(99),
                  child: const LinearProgressIndicator(
                    minHeight: 5,
                    backgroundColor: AppColors.pinkSoft,
                    valueColor: AlwaysStoppedAnimation<Color>(AppColors.accentBlue),
                  ),
                ),
              ],
            ),
          ),
        ],

        // 1c. Clear Warning / Network Diagnostics Banner
        if (!c.isDiscovering && c.lastDiscoveryWarning != null) ...[
          const SizedBox(height: 10),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            decoration: BoxDecoration(
              color: AppColors.redSoft,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: const Color(0x55F43F5E)),
            ),
            child: Row(
              children: [
                const Icon(Icons.info_outline_rounded, color: AppColors.accentRed, size: 19),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    c.lastDiscoveryWarning!,
                    style: const TextStyle(fontSize: 12.5, color: AppColors.textPrimary, fontWeight: FontWeight.w500),
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.close_rounded, size: 17, color: AppColors.textMuted),
                  onPressed: c.clearWarning,
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ),
        ],

        // 2. Post-Download / Finished Sync Bar
        if (c.hasFinishedBatchReadyToClear) ...[
          const SizedBox(height: 12),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            decoration: BoxDecoration(
              color: AppColors.greenSoft,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: const Color(0x55059669)),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  children: [
                    const Icon(Icons.check_circle_rounded, color: AppColors.accentGreen, size: 20),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        '${c.finishedVideoCount} finished clip(s) (${c.visibleCompletedDownloads} saved in Files) — clear finished or sync more.',
                        style: const TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: AppColors.accentGreen,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    OutlinedButton.icon(
                      onPressed: c.isDiscovering ? null : _confirmAndClear,
                      style: OutlinedButton.styleFrom(
                        backgroundColor: Colors.white,
                        side: const BorderSide(color: AppColors.borderPink),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                      ),
                      icon: const Icon(Icons.clear_all_rounded, size: 16, color: AppColors.accentRed),
                      label: Text(
                        'Clear Finished (${c.finishedVideoCount})',
                        style: const TextStyle(fontSize: 12, color: AppColors.accentRed, fontWeight: FontWeight.w700),
                      ),
                    ),
                    const Spacer(),
                    GradientButton(
                      label: 'Discover More (${c.batchSize})',
                      verticalPadding: 8,
                      onPressed: c.isDiscovering ? null : () => _runDiscover(discoverMore: true),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],

        // 3. Link Seed Context Banner (if user pasted a TikTok / YouTube link)
        if (c.lastSeedContext != null) ...[
          const SizedBox(height: 10),
          GlassCard(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            child: Row(
              children: [
                StatusPill(
                  text: c.lastSeedContext!.platform,
                  bgColor: AppColors.blueSoft,
                  textColor: AppColors.accentBlue,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    c.lastSeedContext!.title ??
                        c.lastSeedContext!.note ??
                        c.lastSeedContext!.relatedQueries.join(', '),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary),
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.close_rounded, size: 18, color: AppColors.textMuted),
                  onPressed: c.clearSeedContext,
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          ),
        ],

        const SizedBox(height: 14),

        // 4. Empty Queue OR Focused Single-Video Card
        if (video == null)
          GlassCard(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 40),
            child: Column(
              children: [
                Container(
                  width: 60,
                  height: 60,
                  decoration: const BoxDecoration(
                    gradient: AppColors.primaryGradient,
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(Icons.auto_awesome_rounded, color: Colors.white, size: 30),
                ),
                const SizedBox(height: 14),
                Text(
                  c.clearedVideoCount > 0 ? 'Current Queue Cleared' : 'Ready for Funny Vertical Shorts',
                  textAlign: TextAlign.center,
                  style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 8),
                Text(
                  c.clearedVideoCount > 0
                      ? '${c.clearedVideoCount} previous clip(s) archived. Tap Discover More to fetch up to ${c.batchSize} brand-new EU & US comedy clips, then download only your favorites.'
                      : 'Tap Discover ${c.batchSize} to fetch clean 10s–40s EU & US comedy clips. Preview them and tap Download only on the ones you want!',
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: AppColors.textSecondary, fontSize: 13.5),
                ),
                const SizedBox(height: 18),
                GradientButton(
                  label: c.isDiscovering
                      ? 'Discovering ${c.batchSize}…'
                      : (c.hasAnySeenHistory ? 'Discover More (${c.batchSize} New)' : 'Discover ${c.batchSize} Comedy Shorts'),
                  icon: Icons.bolt_rounded,
                  onPressed: c.isDiscovering ? null : () => _runDiscover(discoverMore: c.hasAnySeenHistory),
                ),
              ],
            ),
          )
        else
          _buildVideoCard(context, c, video),
      ],
    );
  }

  Widget _buildVideoCard(BuildContext context, AppController c, DiscoveredVideo video) {
    final dl = video.latestDownload;
    final dur = DiscoveryFilters.formatDuration(video.durationSec);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        // Queue counter bar
        Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                'Clip ${c.currentQueueIndex + 1} of ${c.queue.length}',
                style: const TextStyle(fontWeight: FontWeight.w700, color: AppColors.textPrimary),
              ),
              Text(
                '15–35 Social · #funny · 10s–40s · ${video.dimensionsLabel}',
                style: const TextStyle(fontSize: 12, color: AppColors.textSecondary, fontWeight: FontWeight.w600),
              ),
            ],
          ),
        ),

        GlassCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // 9:16 Vertical Player
              VerticalVideoPlayer(video: video),
              const SizedBox(height: 16),

              // Title & Subtitle
              Text(
                video.title,
                style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 4),
              Text(
                '${video.creatorName}${dur.isNotEmpty ? ' · $dur' : ''} · ${video.licenseName}',
                style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary),
              ),

              // Live Download Progress Bar if actively downloading
              if (dl != null && dl.isActive) ...[
                const SizedBox(height: 12),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    Builder(
                      builder: (_) {
                        final spd = c.formatSpeedForVideo(video.id);
                        return Text(
                          'Saving to phone Files… ${dl.progressPct}%${spd.isNotEmpty ? ' · $spd' : ''}',
                          style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: AppColors.accentPink),
                        );
                      },
                    ),
                    TextButton(
                      onPressed: () => c.cancelDownload(dl),
                      child: const Text('Cancel', style: TextStyle(color: AppColors.accentRed, fontSize: 12)),
                    ),
                  ],
                ),
                ClipRRect(
                  borderRadius: BorderRadius.circular(99),
                  child: LinearProgressIndicator(
                    value: dl.progressPct / 100.0,
                    minHeight: 7,
                    backgroundColor: AppColors.pinkSoft,
                    valueColor: const AlwaysStoppedAnimation<Color>(AppColors.accentPink),
                  ),
                ),
              ],

              const SizedBox(height: 14),

              const Text(
                'Exact Original Caption',
                style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: AppColors.accentPink),
              ),
              const SizedBox(height: 6),

              TextField(
                controller: _captionCtrl,
                maxLines: 4,
                minLines: 3,
                decoration: const InputDecoration(hintText: 'Exact caption…'),
              ),
              const SizedBox(height: 12),

              // Primary Gradient CTA (user-triggered download for chosen clips)
              GradientButton(
                fullWidth: true,
                icon: video.isDownloaded ? Icons.check_circle_rounded : Icons.download_rounded,
                label: video.isDownloaded
                    ? '✓ DOWNLOADED · COPY CAPTION'
                    : (dl != null && dl.isActive)
                        ? 'DOWNLOADING (${dl.progressPct}%)…'
                        : 'DOWNLOAD VIDEO + COPY CAPTION',
                onPressed: (dl != null && dl.isActive) ? null : () => _handleMainDownloadAndCopy(video),
              ),
              const SizedBox(height: 10),

              // Quick Secondary Actions (Share/Repost, Copy, Source)
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  _outlineBtn(
                    icon: Icons.ios_share_rounded,
                    label: 'Share / Repost',
                    color: AppColors.accentBlue,
                    onTap: () => c.shareForRepost(video, _captionCtrl.text),
                  ),
                  _outlineBtn(
                    icon: Icons.copy_rounded,
                    label: 'Copy',
                    onTap: () async {
                      await c.copyCaption(_captionCtrl.text);
                      if (!context.mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('Exact caption copied.')),
                      );
                    },
                  ),
                  _outlineBtn(
                    icon: Icons.open_in_new_rounded,
                    label: 'Source',
                    onTap: () => launchUrl(Uri.parse(video.sourceUrl), mode: LaunchMode.externalApplication),
                  ),
                ],
              ),

              const Padding(
                padding: EdgeInsets.symmetric(vertical: 14),
                child: Divider(color: AppColors.borderPink, height: 1),
              ),

              // Bottom Workflow Navigation (Never auto-advances)
              Row(
                children: [
                  OutlinedButton(
                    onPressed: c.currentQueueIndex > 0 ? c.previousVideo : null,
                    child: const Text('← Prev'),
                  ),
                  const SizedBox(width: 6),
                  OutlinedButton(
                    onPressed: () => c.markVideoStatus(video.id, 'skipped'),
                    child: const Text('Skip'),
                  ),
                  const SizedBox(width: 6),
                  FilledButton.tonal(
                    style: FilledButton.styleFrom(
                      backgroundColor: AppColors.greenSoft,
                      foregroundColor: AppColors.accentGreen,
                    ),
                    onPressed: () {
                      c.markVideoStatus(video.id, 'posted');
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('Marked as posted!')),
                      );
                    },
                    child: const Text('Posted'),
                  ),
                  const Spacer(),
                  GradientButton(
                    label: 'Next →',
                    verticalPadding: 9,
                    onPressed: c.currentQueueIndex < c.queue.length - 1 ? c.nextVideo : null,
                  ),
                ],
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _outlineBtn({
    required IconData icon,
    required String label,
    Color color = AppColors.textPrimary,
    VoidCallback? onTap,
  }) {
    return OutlinedButton.icon(
      onPressed: onTap,
      icon: Icon(icon, size: 16, color: color),
      label: Text(label, style: TextStyle(fontSize: 12.5, color: color, fontWeight: FontWeight.w600)),
      style: OutlinedButton.styleFrom(
        backgroundColor: Colors.white,
        side: const BorderSide(color: AppColors.borderBlue),
        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
    );
  }
}
