import 'package:flutter/material.dart';
import '../services/discovery_filters.dart';
import '../state/app_controller.dart';
import '../theme/app_theme.dart';
import '../widgets/gradient_scaffold.dart';

class SettingsScreen extends StatefulWidget {
  final AppController controller;

  const SettingsScreen({super.key, required this.controller});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  final _directUrlCtrl = TextEditingController();
  final _directTitleCtrl = TextEditingController();
  final _directCaptionCtrl = TextEditingController();

  final _feedNameCtrl = TextEditingController();
  final _feedUrlCtrl = TextEditingController();

  final _localServerUrlCtrl = TextEditingController();
  final _pexelsKeyCtrl = TextEditingController();
  final _pixabayKeyCtrl = TextEditingController();
  bool _useLocalServer = true;
  bool _hasPexels = false;
  bool _hasPixabay = false;
  bool _testingLocal = false;

  @override
  void initState() {
    super.initState();
    _loadSettingsState();
  }

  Future<void> _loadSettingsState() async {
    final disc = widget.controller.discoveryService;
    final px = (await disc.getPexelsKey()).isNotEmpty;
    final pb = (await disc.getPixabayKey()).isNotEmpty;
    if (mounted) {
      setState(() {
        _localServerUrlCtrl.text = widget.controller.localServerUrl;
        _useLocalServer = widget.controller.useLocalServer;
        _hasPexels = px;
        _hasPixabay = pb;
      });
    }
  }

  @override
  void dispose() {
    _directUrlCtrl.dispose();
    _directTitleCtrl.dispose();
    _directCaptionCtrl.dispose();
    _feedNameCtrl.dispose();
    _feedUrlCtrl.dispose();
    _localServerUrlCtrl.dispose();
    _pexelsKeyCtrl.dispose();
    _pixabayKeyCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.controller;

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 28),
      children: [
        // 1. Phone Internal Storage Location (Manual Download Only)
        GlassCard(
          margin: const EdgeInsets.only(bottom: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Phone Local Storage (Files App)',
                style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 8),
              Text(
                'Folder: ${c.localStoragePath}',
                style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary, fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 4),
              Text(
                'Saved: ${c.completedDownloads} chosen video(s) (${DiscoveryFilters.formatBytes(c.totalDownloadedBytes)})',
                style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: AppColors.accentGreen),
              ),
              const SizedBox(height: 8),
              const Text(
                'Auto-download is disabled — tap Download only on the clips you want in Queue or Videos to save them directly into your phone\'s Files folder.',
                style: TextStyle(fontSize: 12, color: AppColors.textMuted),
              ),
            ],
          ),
        ),

        // 2. Localhost Backend Sync (Desktop / Browser / USB-tethered Android)
        GlassCard(
          margin: const EdgeInsets.only(bottom: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  const Expanded(
                    child: Text(
                      'Localhost API Sync (Backend Server)',
                      style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
                    ),
                  ),
                  StatusPill(
                    text: _useLocalServer ? '✓ Auto-Sync On' : 'Direct Mode',
                    bgColor: _useLocalServer ? AppColors.blueSoft : AppColors.pinkSoft,
                    textColor: _useLocalServer ? AppColors.accentBlue : AppColors.accentPink,
                  ),
                ],
              ),
              const SizedBox(height: 4),
              const Text(
                'Auto-detects localhost (127.0.0.1), USB adb reverse, Emulator (10.0.2.2), or your PC Wi-Fi IP (:8787), with automatic direct open API fallback on mobile.',
                style: TextStyle(fontSize: 12, color: AppColors.textSecondary),
              ),
              const SizedBox(height: 8),
              SwitchListTile.adaptive(
                contentPadding: EdgeInsets.zero,
                title: const Text('Use Local / Wi-Fi Sync when available', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700)),
                value: _useLocalServer,
                onChanged: (v) => setState(() => _useLocalServer = v),
              ),
              TextField(
                controller: _localServerUrlCtrl,
                decoration: const InputDecoration(
                  labelText: 'Server URL (localhost or http://<PC-WiFi-IP>:8787)',
                  hintText: 'http://127.0.0.1:8787',
                ),
              ),
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  GradientButton(
                    label: 'Save URL',
                    verticalPadding: 10,
                    onPressed: () async {
                      await c.saveLocalServerSettings(
                        url: _localServerUrlCtrl.text,
                        enabled: _useLocalServer,
                      );
                      if (!context.mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        SnackBar(content: Text('Sync URL saved (${c.localServerUrl}).')),
                      );
                    },
                  ),
                  OutlinedButton(
                    onPressed: _testingLocal
                        ? null
                        : () async {
                            setState(() => _testingLocal = true);
                            await c.saveLocalServerSettings(
                              url: _localServerUrlCtrl.text,
                              enabled: _useLocalServer,
                            );
                            final testRes = await c.discoveryService.testLocalhostServer(
                              c.localServerUrl,
                              autoDiscover: true,
                            );
                            if (testRes.ok && testRes.resolvedUrl != null) {
                              _localServerUrlCtrl.text = testRes.resolvedUrl!;
                              await c.saveLocalServerSettings(
                                url: testRes.resolvedUrl!,
                                enabled: _useLocalServer,
                              );
                            }
                            if (!mounted) return;
                            setState(() => _testingLocal = false);
                            if (!context.mounted) return;
                            ScaffoldMessenger.of(context).showSnackBar(
                              SnackBar(
                                content: Text(testRes.message),
                                duration: const Duration(seconds: 4),
                              ),
                            );
                          },
                    child: Text(_testingLocal ? 'Scanning Wi-Fi…' : 'Auto-Find & Test'),
                  ),
                ],
              ),
            ],
          ),
        ),

        // 3. Optional Fast Video Discovery APIs (Pexels / Pixabay Free HD 9:16 Keys)
        GlassCard(
          margin: const EdgeInsets.only(bottom: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  const Expanded(
                    child: Text(
                      'Fast HD Video APIs (Optional)',
                      style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
                    ),
                  ),
                  if (_hasPexels || _hasPixabay)
                    const StatusPill(
                      text: '✓ CDN Boost On',
                      bgColor: AppColors.greenSoft,
                      textColor: AppColors.accentGreen,
                    ),
                ],
              ),
              const SizedBox(height: 4),
              const Text(
                'Built-in Archive & Wikimedia work with zero keys. Add free Pexels or Pixabay keys for extra fast-CDN 9:16 clips.',
                style: TextStyle(fontSize: 12, color: AppColors.textSecondary),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _pexelsKeyCtrl,
                obscureText: true,
                decoration: InputDecoration(
                  labelText: 'Pexels API Key (optional)',
                  hintText: _hasPexels ? 'Pexels Key saved (enter new to replace)' : 'Free key from pexels.com/api',
                ),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _pixabayKeyCtrl,
                obscureText: true,
                decoration: InputDecoration(
                  labelText: 'Pixabay API Key (optional)',
                  hintText: _hasPixabay ? 'Pixabay Key saved (enter new to replace)' : 'Free key from pixabay.com/api/docs',
                ),
              ),
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  GradientButton(
                    label: 'Save Video APIs',
                    verticalPadding: 10,
                    onPressed: () async {
                      await c.discoveryService.saveDiscoveryApiKeys(
                        pexelsKey: _pexelsKeyCtrl.text,
                        pixabayKey: _pixabayKeyCtrl.text,
                      );
                      _pexelsKeyCtrl.clear();
                      _pixabayKeyCtrl.clear();
                      await _loadSettingsState();
                      if (!context.mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text('Video discovery API keys saved securely.')),
                      );
                    },
                  ),
                  if (_hasPexels || _hasPixabay)
                    TextButton(
                      onPressed: () async {
                        await c.discoveryService.saveDiscoveryApiKeys(clearAll: true);
                        await _loadSettingsState();
                        if (!context.mounted) return;
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('Cleared Pexels/Pixabay API keys.')),
                        );
                      },
                      child: const Text('Clear Keys', style: TextStyle(color: AppColors.accentRed)),
                    ),
                ],
              ),
            ],
          ),
        ),

        // 4. Import Direct Video URL
        GlassCard(
          margin: const EdgeInsets.only(bottom: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Import Direct Video URL (.mp4 / .webm)',
                style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _directUrlCtrl,
                keyboardType: TextInputType.url,
                decoration: const InputDecoration(hintText: 'https://example.com/funny-clip.mp4'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _directTitleCtrl,
                decoration: const InputDecoration(hintText: 'Title (optional)'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _directCaptionCtrl,
                decoration: const InputDecoration(hintText: 'Caption (optional)'),
              ),
              const SizedBox(height: 12),
              GradientButton(
                label: 'Add to Queue',
                onPressed: () async {
                  final res = await c.importDirectUrl(
                    url: _directUrlCtrl.text,
                    title: _directTitleCtrl.text,
                    caption: _directCaptionCtrl.text,
                  );
                  if (!context.mounted) return;
                  if (res.ok) {
                    _directUrlCtrl.clear();
                    _directTitleCtrl.clear();
                    _directCaptionCtrl.clear();
                  }
                  ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(res.message)));
                },
              ),
            ],
          ),
        ),

        // 4. Custom RSS Video Feeds
        GlassCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Custom RSS Video Feeds',
                style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _feedNameCtrl,
                decoration: const InputDecoration(hintText: 'Feed name'),
              ),
              const SizedBox(height: 8),
              TextField(
                controller: _feedUrlCtrl,
                keyboardType: TextInputType.url,
                decoration: const InputDecoration(hintText: 'https://example.com/videos.rss'),
              ),
              const SizedBox(height: 10),
              GradientButton(
                label: 'Add RSS Feed',
                verticalPadding: 10,
                onPressed: () async {
                  if (_feedNameCtrl.text.trim().isEmpty || _feedUrlCtrl.text.trim().isEmpty) return;
                  await c.addRssFeed(_feedNameCtrl.text, _feedUrlCtrl.text);
                  _feedNameCtrl.clear();
                  _feedUrlCtrl.clear();
                  if (!context.mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('RSS feed saved.')));
                },
              ),
              if (c.rssSources.isNotEmpty) ...[
                const SizedBox(height: 12),
                for (final s in c.rssSources)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    dense: true,
                    title: Text(s.name, style: const TextStyle(fontWeight: FontWeight.w600)),
                    subtitle: Text(s.url, maxLines: 1, overflow: TextOverflow.ellipsis),
                    trailing: IconButton(
                      icon: const Icon(Icons.delete_outline_rounded, color: AppColors.accentRed),
                      onPressed: () => c.removeRssFeed(s.id),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}
