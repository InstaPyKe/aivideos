import 'package:flutter/material.dart';
import '../state/app_controller.dart';
import '../theme/app_theme.dart';
import '../widgets/gradient_scaffold.dart';
import 'queue_screen.dart';
import 'settings_screen.dart';
import 'videos_screen.dart';

class HomeShell extends StatelessWidget {
  final AppController controller;

  const HomeShell({super.key, required this.controller});

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final pages = [
          QueueScreen(controller: controller),
          VideosScreen(controller: controller),
          SettingsScreen(controller: controller),
        ];

        return GradientBackground(
          child: Scaffold(
            backgroundColor: Colors.transparent,
            appBar: AppBar(
              title: Row(
                children: [
                  Container(
                    width: 30,
                    height: 30,
                    decoration: BoxDecoration(
                      gradient: AppColors.primaryGradient,
                      borderRadius: BorderRadius.circular(9),
                    ),
                    child: const Icon(Icons.play_arrow_rounded, color: Colors.white, size: 20),
                  ),
                  const SizedBox(width: 10),
                  ShaderMask(
                    shaderCallback: (bounds) => AppColors.primaryGradient.createShader(bounds),
                    child: const Text(
                      'ClipFlow AI',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w800,
                        color: Colors.white,
                        letterSpacing: -0.3,
                      ),
                    ),
                  ),
                ],
              ),
              actions: [
                if (controller.activeDownloads > 0)
                  Padding(
                    padding: const EdgeInsets.only(right: 12),
                    child: StatusPill(
                      text: 'Saving ${controller.activeDownloads}…',
                      bgColor: AppColors.pinkSoft,
                      textColor: AppColors.accentPink,
                    ),
                  )
                else if (controller.completedDownloads > 0)
                  Padding(
                    padding: const EdgeInsets.only(right: 12),
                    child: StatusPill(
                      text: '✓ ${controller.completedDownloads} Saved',
                      bgColor: AppColors.greenSoft,
                      textColor: AppColors.accentGreen,
                    ),
                  ),
              ],
            ),
            body: SafeArea(
              top: false,
              child: IndexedStack(
                index: controller.activeTabIndex,
                children: pages,
              ),
            ),
            bottomNavigationBar: NavigationBar(
              selectedIndex: controller.activeTabIndex,
              onDestinationSelected: controller.setTab,
              destinations: const [
                NavigationDestination(
                  icon: Icon(Icons.download_for_offline_outlined),
                  selectedIcon: Icon(Icons.download_for_offline_rounded),
                  label: 'Queue',
                ),
                NavigationDestination(
                  icon: Icon(Icons.grid_view_outlined),
                  selectedIcon: Icon(Icons.grid_view_rounded),
                  label: 'Videos',
                ),
                NavigationDestination(
                  icon: Icon(Icons.tune_outlined),
                  selectedIcon: Icon(Icons.tune_rounded),
                  label: 'Settings',
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
