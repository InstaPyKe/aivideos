import 'package:flutter/material.dart';
import 'screens/home_shell.dart';
import 'state/app_controller.dart';
import 'theme/app_theme.dart';

void main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final controller = AppController();
  await controller.initialize();
  runApp(ClipFlowApp(controller: controller));
}

class ClipFlowApp extends StatelessWidget {
  final AppController controller;

  const ClipFlowApp({super.key, required this.controller});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'ClipFlow AI',
      debugShowCheckedModeBanner: false,
      theme: AppTheme.build(),
      home: HomeShell(controller: controller),
    );
  }
}
